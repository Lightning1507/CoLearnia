"""Contract/measurement regressions for the Linux-only SCRUM-122 harness."""

from array import array
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("dynamic_poc", Path(__file__).with_name("spike-recording-dynamic.py"))
poc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(poc)


class MarkerTests(unittest.TestCase):
    @staticmethod
    def signals(offset):
        video = bytes(220 if i % 15 < 2 else 0 for i in range(90))
        pcm = array("f", (0.5 if (i / 48000 - offset) % 1 < 0.12 else 0 for i in range(48000 * 6)))
        return video, pcm

    def test_audio_lag_is_measured_instead_of_inferred_from_duration(self):
        pairs = poc.marker_edges(*self.signals(0.03))
        self.assertEqual(len(pairs), 5)
        for _, lag in pairs:
            self.assertAlmostEqual(lag, 0.03, places=6)

    def test_audio_lead_keeps_its_sign(self):
        for _, lag in poc.marker_edges(*self.signals(-0.03)):
            self.assertAlmostEqual(lag, -0.03, places=6)

    def test_missing_audio_does_not_report_zero_drift(self):
        video, pcm = self.signals(0)
        self.assertEqual(poc.marker_edges(video, array("f", [0]) * len(pcm)), [])

    def test_window_boundary_does_not_pair_a_clipped_pulse_with_the_previous_second(self):
        video, pcm = self.signals(0.03)
        video = video[:-1] + bytes([220])
        self.assertTrue(all(abs(lag - 0.03) < 0.001 for _, lag in poc.marker_edges(video, pcm)))


class AdmissionTests(unittest.TestCase):
    def test_capture_deadline_cuts_fallback_without_waiting_for_node(self):
        self.capture.capture_deadline = 10
        with patch("recording_capture.time.monotonic", return_value=11):
            self.assertEqual(self.capture.fallback_gate(None, None), poc.Gst.PadProbeReturn.DROP)
        # A delayed/old callback or clock observation cannot reopen the cut.
        with patch("recording_capture.time.monotonic", return_value=9):
            self.assertEqual(self.capture.fallback_gate(None, None), poc.Gst.PadProbeReturn.DROP)

    @classmethod
    def setUpClass(cls):
        poc.Gst.init(None)

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="scrum122-unit-")
        self.capture = poc.Capture()
        self.capture.open(Path(self.directory.name) / "capture.mp4", 0)

    def tearDown(self):
        self.capture.close()
        self.directory.cleanup()

    def test_non_main_is_rejected_before_receiver_creation(self):
        with self.assertRaisesRegex(RuntimeError, "non-MAIN"):
            self.capture.add({"name": "private", "scope": "ACTIVITY"})
        self.assertFalse(self.capture.branches)

    def test_late_source_after_cut_cannot_reopen_input(self):
        self.capture.stopped = True
        with self.assertRaisesRegex(RuntimeError, "stopped"):
            self.capture.add({"name": "late", "scope": "MAIN", "ip": "127.0.0.1"})

    def test_missing_owner_ack_is_not_an_input_stopped_confirmation(self):
        self.capture.running_ns = lambda: 2 * poc.SECOND
        with self.assertRaisesRegex(RuntimeError, "did not confirm"):
            self.capture.cut_input(Mock(call=Mock(return_value={"inputStopped": False})))
        self.assertTrue(self.capture.stopped)
        self.assertFalse(self.capture.stats["inputStopped"])

    def test_close_releases_owned_probes_and_is_idempotent(self):
        self.assertTrue(self.capture.probes)
        self.capture.close()
        self.capture.close()
        self.assertFalse(self.capture.probes)
        self.assertFalse(self.capture.queues)
        self.assertEqual(self.capture.pipeline.get_state(0)[1], poc.Gst.State.NULL)

    def test_missing_plugin_fails_preflight(self):
        with patch.object(poc.Gst.ElementFactory, "find", return_value=None):
            with self.assertRaisesRegex(RuntimeError, "Missing plugin"):
                poc.inventory(Path(self.directory.name))

    def test_insufficient_disk_fails_before_capture(self):
        with patch.object(poc.shutil, "disk_usage", return_value=Mock(free=0)):
            with self.assertRaisesRegex(RuntimeError, "256 MiB"):
                poc.inventory(Path(self.directory.name))


class InitializationTests(unittest.TestCase):
    def test_real_node_handshake_timeout_reaps_process_and_closes_pipes(self):
        with tempfile.TemporaryDirectory() as root:
            script = Path(root) / "silent.mjs"
            script.write_text("setInterval(() => {}, 1000);\n")
            fixture = poc.Fixture()
            original_read = fixture.read
            with patch.object(poc, "Fixture", return_value=fixture), \
                    patch.object(fixture, "read", side_effect=lambda _: original_read(0.05)):
                row = poc.run_case("zero", SimpleNamespace(output_dir=Path(root), rtp_fixture=script))
            self.assertEqual(row["error"], "Fixture command deadline")
            self.assertTrue(row["fixtureStopped"])
            self.assertIsNotNone(fixture.process.poll())
            self.assertTrue(fixture.process.stdin.closed)
            self.assertTrue(fixture.process.stdout.closed)

    def test_real_node_invalid_ready_is_reaped(self):
        with tempfile.TemporaryDirectory() as root:
            script = Path(root) / "invalid.mjs"
            script.write_text('console.log(JSON.stringify({event:"wrong"})); setInterval(() => {}, 1000);\n')
            fixture = poc.Fixture()
            with patch.object(poc, "Fixture", return_value=fixture):
                row = poc.run_case("zero", SimpleNamespace(output_dir=Path(root), rtp_fixture=script))
            self.assertEqual(row["error"], "Fixture did not become ready")
            self.assertTrue(row["fixtureStopped"])
            self.assertIsNotNone(fixture.process.poll())

    def test_spawn_failure_is_reported_without_claiming_a_writer(self):
        with tempfile.TemporaryDirectory() as root:
            with patch.object(poc.subprocess, "Popen", side_effect=OSError("Spawn failure")):
                row = poc.run_case("zero", SimpleNamespace(output_dir=Path(root), rtp_fixture=Path("stub")))
            self.assertEqual(row["error"], "Spawn failure")
            self.assertTrue(row["fixtureStopped"])
            self.assertFalse(row["writerCreated"])

    def test_handshake_cleanup_failure_keeps_original_and_closes_pipes(self):
        with tempfile.TemporaryDirectory() as root:
            process = Mock(pid=1234)
            process.poll.return_value = None
            with patch.object(poc.subprocess, "Popen", return_value=process), \
                    patch.object(poc.Fixture, "read", side_effect=RuntimeError("Handshake timeout")), \
                    patch.object(poc.os, "killpg", side_effect=PermissionError("Kill denied")):
                row = poc.run_case("zero", SimpleNamespace(output_dir=Path(root), rtp_fixture=Path("stub")))
            self.assertEqual(row["error"], "Handshake timeout")
            self.assertEqual(row["cleanupErrors"][0]["error"], "Kill denied")
            self.assertFalse(row["fixtureStopped"])
            process.stdin.close.assert_called_once()
            process.stdout.close.assert_called_once()

    def test_existing_case_directory_is_not_modified(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root) / "zero"
            directory.mkdir()
            (directory / "capture.mp4").write_bytes(b"existing")
            row = poc.run_case("zero", SimpleNamespace(output_dir=Path(root), rtp_fixture=Path("stub")))
            self.assertEqual(row["status"], "failed")
            self.assertEqual(row["partialOutput"]["state"], "not-inspected")
            self.assertEqual((directory / "capture.mp4").read_bytes(), b"existing")

    def test_handshake_timeout_closes_spawned_process_and_pipes_and_persists(self):
        with tempfile.TemporaryDirectory() as root:
            process = Mock(pid=1234)
            process.poll.side_effect = [None, 0]
            with patch.object(poc.subprocess, "Popen", return_value=process), \
                    patch.object(poc.Fixture, "read", side_effect=RuntimeError("Handshake timeout")), \
                    patch.object(poc.os, "killpg") as kill, \
                    patch.object(poc, "inventory", return_value={}), patch.object(poc, "emit"), \
                    patch("sys.argv", ["poc", "--output-dir", str(Path(root) / "run"), "--cases", "zero"]):
                with self.assertRaises(SystemExit):
                    poc.main()
            kill.assert_called_once_with(1234, poc.signal.SIGKILL)
            process.wait.assert_called_once_with(timeout=5)
            process.stdin.close.assert_called_once()
            process.stdout.close.assert_called_once()
            row = json.loads((Path(root) / "run/results.json").read_text())[0]
            self.assertEqual(row["error"], "Handshake timeout")
            self.assertEqual(row["initializationStage"], "fixture")
            self.assertTrue(row["fixtureStopped"])
            self.assertFalse(row["writerCreated"])
            self.assertIsNone(row["writerStopped"])

    def test_capture_constructor_failure_closes_fixture_and_persists(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = Mock(version={"event": "ready"})
            fixture.process.poll.return_value = 0
            with patch.object(poc, "Fixture", return_value=fixture), \
                    patch.object(poc, "Capture", side_effect=RuntimeError("Capture constructor failure")), \
                    patch.object(poc, "inventory", return_value={}), patch.object(poc, "emit"), \
                    patch("sys.argv", ["poc", "--output-dir", str(Path(root) / "run"), "--cases", "zero"]):
                with self.assertRaises(SystemExit):
                    poc.main()
            fixture.close.assert_called_once()
            row = json.loads((Path(root) / "run/results.json").read_text())[0]
            self.assertEqual(row["error"], "Capture constructor failure")
            self.assertTrue(row["fixtureStopped"])
            self.assertFalse(row["samplerCreated"])

    def test_partial_writer_open_failure_closes_writer_and_fixture(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = Mock(version={"event": "ready"})
            fixture.process.poll.return_value = 0
            capture = poc.Capture()
            pipeline = Mock()
            pipeline.get_state.return_value = (None, poc.Gst.State.NULL, None)

            def fail_open(*_):
                capture.pipeline = pipeline
                (Path(root) / "zero/capture.mp4").write_bytes(b"partial")
                raise RuntimeError("Writer initialization failure")

            with patch.object(poc, "Fixture", return_value=fixture), \
                    patch.object(poc, "Capture", return_value=capture), \
                    patch.object(capture, "open", side_effect=fail_open):
                row = poc.run_case("zero", SimpleNamespace(output_dir=Path(root), rtp_fixture=Path("stub")))
            self.assertEqual(row["error"], "Writer initialization failure")
            self.assertTrue(row["writerClosed"])
            self.assertTrue(row["fixtureStopped"])
            self.assertTrue(row["partialRemoved"])
            pipeline.set_state.assert_called_with(poc.Gst.State.NULL)

    def test_sampler_start_failure_closes_all_allocated_resources(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = Mock(version={"event": "ready"})
            fixture.process.poll.return_value = 0
            capture = Mock(closed=True, stats={}, queues={})
            capture.pipeline.get_state.return_value = (None, poc.Gst.State.NULL, None)
            sampler = Mock()
            sampler.start.side_effect = RuntimeError("Thread start failure")
            sampler.close.return_value = {}
            sampler.thread.is_alive.return_value = False
            with patch.object(poc, "Fixture", return_value=fixture), \
                    patch.object(poc, "Capture", return_value=capture), \
                    patch.object(poc, "Resources", return_value=sampler):
                row = poc.run_case("zero", SimpleNamespace(output_dir=Path(root), rtp_fixture=Path("stub")))
            self.assertEqual(row["error"], "Thread start failure")
            capture.close.assert_called_once()
            fixture.close.assert_called_once()
            sampler.close.assert_called_once()


class TeardownTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="scrum122-teardown-")
        self.root = Path(self.directory.name)
        self.capture = Mock(closed=False, stats={}, queues={})
        self.capture.wait.side_effect = RuntimeError("Original capture failure")
        self.capture.close.side_effect = RuntimeError("Writer did not reach NULL")
        self.capture.pipeline.get_state.return_value = (None, poc.Gst.State.PLAYING, None)
        self.fixture = Mock(version={"event": "ready"})
        self.fixture.process.poll.return_value = 0
        self.resources = Mock()
        self.resources.close.return_value = {"samples": 1}
        self.resources.thread.is_alive.return_value = False
        self.capture.open.side_effect = self.fake_capture

    def tearDown(self):
        self.directory.cleanup()

    def fake_capture(self, output, _delay):
        output.write_bytes(b"partial")
        return self.capture

    def run_case(self):
        with patch.object(poc, "Fixture", return_value=self.fixture), \
                patch.object(poc, "Capture", return_value=self.capture), \
                patch.object(poc, "Resources", return_value=self.resources):
            return poc.run_case("zero", SimpleNamespace(output_dir=self.root, rtp_fixture=Path("stub")))

    def test_writer_failure_still_closes_fixture_and_sampler_and_preserves_original(self):
        result = self.run_case()
        self.fixture.close.assert_called_once()
        self.resources.close.assert_called_once()
        self.assertEqual(result["error"], "Original capture failure")
        self.assertEqual(result["cleanupErrors"][0]["error"], "Writer did not reach NULL")
        self.assertEqual(result["status"], "failed")
        self.assertFalse(result["writerStopped"])
        self.assertFalse(result["writerClosed"])
        self.assertTrue(result["fixtureStopped"])
        self.assertTrue(result["samplerStopped"])
        self.assertEqual(result["partialOutput"]["raw"]["state"], "retained")
        self.assertFalse(result["partialRemoved"])

    def test_writer_null_does_not_claim_complete_close_and_allows_partial_removal(self):
        self.capture.pipeline.get_state.return_value = (None, poc.Gst.State.NULL, None)
        result = self.run_case()
        self.assertTrue(result["writerStopped"])
        self.assertFalse(result["writerClosed"])
        self.assertTrue(result["partialRemoved"])
        self.assertFalse((self.root / "zero" / "capture.mp4").exists())

    def test_fixture_close_failure_does_not_skip_sampler(self):
        self.fixture.close.side_effect = RuntimeError("Fixture close failure")
        self.fixture.process.poll.return_value = None
        result = self.run_case()
        self.resources.close.assert_called_once()
        self.assertFalse(result["fixtureStopped"])
        self.assertEqual([row["resource"] for row in result["cleanupErrors"]], ["writer", "fixture"])
        self.assertEqual(result["error"], "Original capture failure")

    def test_sampler_failure_is_recorded_without_replacing_original(self):
        self.resources.close.side_effect = RuntimeError("Sampler close failure")
        self.resources.thread.is_alive.return_value = True
        result = self.run_case()
        self.assertFalse(result["samplerStopped"])
        self.assertEqual(result["cleanupErrors"][-1]["resource"], "sampler")
        self.assertEqual(result["error"], "Original capture failure")

    def test_close_error_itself_fails_case_without_an_operation_error(self):
        self.capture.wait.side_effect = None
        self.capture.stop.return_value = {}
        self.fixture.call.return_value = {"error": "INPUT_STOPPED"}
        result = self.run_case()
        self.assertEqual(result["error"], "Writer did not reach NULL")
        self.assertEqual(result["status"], "failed")
        self.fixture.close.assert_called_once()
        self.resources.close.assert_called_once()

    def test_main_persists_failed_teardown_before_nonzero_exit(self):
        output = self.root / "run"
        with patch.object(poc, "Fixture", return_value=self.fixture), \
                patch.object(poc, "Capture", return_value=self.capture), \
                patch.object(poc, "Resources", return_value=self.resources), \
                patch.object(poc, "inventory", return_value={}), \
                patch.object(poc, "emit"), \
                patch("sys.argv", ["poc", "--output-dir", str(output), "--cases", "zero,baseline"]):
            with self.assertRaises(SystemExit) as raised:
                poc.main()
        self.assertEqual(raised.exception.code, 1)
        rows = json.loads((output / "results.json").read_text())
        self.assertEqual(len(rows), 1)
        self.assertFalse((output / "baseline").exists())
        saved = rows[0]
        self.assertEqual(saved["error"], "Original capture failure")
        self.assertTrue(saved["fixtureStopped"])
        self.assertTrue(saved["samplerStopped"])
        self.assertFalse(saved["writerStopped"])

    def test_partial_unlink_failure_still_reports_final_file_and_original_error(self):
        self.capture.pipeline.get_state.return_value = (None, poc.Gst.State.NULL, None)
        with patch.object(Path, "unlink", side_effect=PermissionError("Cannot remove partial")):
            result = self.run_case()
        self.assertEqual(result["error"], "Original capture failure")
        self.assertEqual(result["partialOutput"]["raw"]["state"], "retained")
        self.assertEqual(result["partialOutput"]["final"]["state"], "absent")
        self.assertEqual(result["cleanupErrors"][-1]["resource"], "partial-raw")
        self.assertFalse(result["partialRemoved"])


if __name__ == "__main__":
    unittest.main()
