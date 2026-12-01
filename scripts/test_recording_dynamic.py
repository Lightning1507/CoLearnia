"""Contract/measurement regressions for the Linux-only SCRUM-122 harness."""

from array import array
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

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
    @classmethod
    def setUpClass(cls):
        poc.Gst.init(None)

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="scrum122-unit-")
        self.capture = poc.Capture(Path(self.directory.name) / "capture.mp4", 0)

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


if __name__ == "__main__":
    unittest.main()
