"""SCRUM-122 Linux PoC: real mediasoup RTP, dynamic GStreamer, local sink only.

Never mounts a production recording handler or commits READY. Fixture MAIN facts
are synthetic; they cannot substitute for M4 authorization in the consumer task.
"""

import argparse
from array import array
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import selectors
import shutil
import signal
import subprocess
from threading import Event, Lock, Thread
import time

import gi

gi.require_version("Gst", "1.0")
from gi.repository import Gst

SECOND = Gst.SECOND
QUEUE_BYTES = 8 * 1024 * 1024
REQUIRED = (
    "rtpbin", "udpsrc", "rtpvp8depay", "rtpopusdepay", "vp8dec", "opusdec",
    "compositor", "audiomixer", "x264enc", "h264parse", "avenc_aac", "aacparse",
    "mp4mux", "filesink", "videotestsrc", "audiotestsrc",
)


def emit(**fields):
    print(json.dumps(fields), flush=True)


class Fixture:
    def __init__(self):
        self.process = None
        self.sequence = 0
        self.version = None

    def open(self, path):
        self.process = subprocess.Popen(
            ["node", str(path)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            start_new_session=True,
        )
        self.sequence = 0
        self.version = self.read(10)
        if self.version.get("event") != "ready":
            raise RuntimeError("Fixture did not become ready")

    def read(self, timeout):
        with selectors.DefaultSelector() as selector:
            selector.register(self.process.stdout, selectors.EVENT_READ)
            if not selector.select(timeout):
                raise RuntimeError("Fixture command deadline")
            line = self.process.stdout.readline()
        if not line:
            raise RuntimeError(f"Fixture exited: {self.process.poll()}")
        return json.loads(line)

    def call(self, op, **fields):
        self.sequence += 1
        self.process.stdin.write(json.dumps({"id": self.sequence, "op": op, **fields}).encode() + b"\n")
        self.process.stdin.flush()
        response = self.read(8)
        if response.get("id") != self.sequence:
            raise RuntimeError("Fixture response identity mismatch")
        return response

    def close(self):
        if self.process is None:
            return
        try:
            if self.process.poll() is None:
                try:
                    if self.version and self.version.get("event") == "ready":
                        self.call("stop")
                        self.call("finish")
                    else:
                        os.killpg(self.process.pid, signal.SIGKILL)
                    self.process.wait(timeout=5)
                except (RuntimeError, OSError, subprocess.TimeoutExpired):
                    try:
                        os.killpg(self.process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    self.process.wait(timeout=5)
        finally:
            try:
                self.process.stdin.close()
            finally:
                self.process.stdout.close()


class Resources:
    """Sample the full descendant tree, including exited children seen earlier.

    RSS is instantaneous sum, CPU/IO cumulative high-water per pid/starttime.
    Shorter-than-sample processes can be missed; report the sampling interval.
    """
    def __init__(self, root, queues):
        self.root = root
        self.queues = queues
        self.done = Event()
        self.seen = {}
        self.initial_cpu = {}
        self.metrics = {"rssTreePeakKiB": 0, "diskPeakBytes": 0, "queuePeaks": {}, "samples": 0}
        self.thread = Thread(target=self.sample, daemon=True)

    def start(self):
        self.thread.start()

    def sample(self):
        while not self.done.is_set():
            records = {}
            for path in Path("/proc").glob("[0-9]*/stat"):
                try:
                    text = path.read_text()
                    fields = text[text.rindex(")") + 2:].split()
                    pid = int(path.parent.name)
                    records[pid] = (int(fields[1]), fields, path.parent)
                except (OSError, ValueError, IndexError):
                    continue
            family = {os.getpid()}
            while True:
                added = {pid for pid, (parent, _, _) in records.items() if parent in family} - family
                if not added:
                    break
                family |= added
            rss = 0
            for pid in family:
                if pid not in records:
                    continue
                _, fields, path = records[pid]
                key = (pid, fields[19])
                cpu = (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")
                rss += int(fields[21]) * os.sysconf("SC_PAGE_SIZE") // 1024
                try:
                    io = dict(line.split(": ", 1) for line in (path / "io").read_text().splitlines())
                except OSError:
                    io = {}
                self.initial_cpu.setdefault(key, cpu if pid == os.getpid() else 0)
                self.seen[key] = (cpu, int(io.get("read_bytes", 0)), int(io.get("write_bytes", 0)))
            self.metrics["rssTreePeakKiB"] = max(self.metrics["rssTreePeakKiB"], rss)
            disk = 0
            for artifact in self.root.glob("*"):
                try:
                    disk += artifact.stat().st_size if artifact.is_file() else 0
                except FileNotFoundError:
                    pass
            self.metrics["diskPeakBytes"] = max(self.metrics["diskPeakBytes"], disk)
            for name, queue in list(self.queues.items()):
                peak = self.metrics["queuePeaks"].setdefault(name, {"buffers": 0, "bytes": 0, "timeNs": 0})
                for key, prop in (("buffers", "buffers"), ("bytes", "bytes"), ("timeNs", "time")):
                    peak[key] = max(peak[key], queue.get_property("current-level-" + prop))
            self.metrics["pidsPeak"] = max(self.metrics.get("pidsPeak", 0), int(Path("/sys/fs/cgroup/pids.current").read_text()))
            self.metrics["samples"] += 1
            self.done.wait(0.05)

    def close(self):
        self.done.set()
        if self.thread.ident is not None:
            self.thread.join(timeout=2)
        if self.thread.is_alive():
            raise RuntimeError("Resource sampler did not stop")
        self.metrics.update(
            cpuTreeSeconds=sum(row[0] - self.initial_cpu[key] for key, row in self.seen.items()),
            procReadBytes=sum(row[1] for row in self.seen.values()),
            procWriteBytes=sum(row[2] for row in self.seen.values()),
            sampledProcesses=len(self.seen), sampleIntervalMs=50,
        )
        return self.metrics


from recording_capture import Capture


def inspect(output, stop_seconds):
    metadata = json.loads(subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(output)], timeout=15,
    ))
    streams = {s["codec_type"]: s for s in metadata["streams"]}
    if {kind: s["codec_name"] for kind, s in streams.items()} != {"video": "h264", "audio": "aac"}:
        raise RuntimeError("Expected MP4 H264/AAC")
    video = streams["video"]
    if (video["width"], video["height"], video["avg_frame_rate"]) != (1280, 720, "15/1"):
        raise RuntimeError("Unexpected target profile")
    duration = float(metadata["format"]["duration"])
    if abs(duration - stop_seconds) > 0.3:
        raise RuntimeError(f"Duration {duration} differs from input cut {stop_seconds}")
    seeks = [min(1, duration / 3), max(0, duration - 0.3)]
    for position in seeks:
        subprocess.run(["ffmpeg", "-v", "error", "-xerror", "-ss", str(position), "-i", str(output),
                        "-frames:v", "1", "-f", "null", "-"], timeout=15, check=True, capture_output=True)
    with output.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    return {"durationSeconds": duration, "durationDeltaMs": (duration - stop_seconds) * 1000,
            "codecs": "h264/aac", "profile": "1280x720/15", "seekSeconds": seeks,
            "storedBytes": output.stat().st_size, "sha256": digest}


def marker_edges(video, pcm):
    visual = [i / 15 for i, value in enumerate(video) if value > 150 and (not i or video[i - 1] <= 150)]
    audio = []
    active = False
    for i in range(0, len(pcm) - 480, 480):
        loud = math.sqrt(sum(x * x for x in pcm[i:i + 480]) / 480) > 0.08
        if loud and not active:
            audio.append(i / 48000)
        active = loud
    end = min(len(video) / 15, len(pcm) / 48000)
    return [(t, min(audio, key=lambda a: abs(a - t)) - t) for t in visual if 0.5 < t < end - 0.5 and audio]


def sync_markers(output, duration):
    # Fixed-size decode windows keep inspection memory bounded even for long clips.
    windows = [0] if duration < 12 else sorted({0, max(0, duration / 2 - 3), max(0, duration - 7)})
    measurements = []
    for position in windows:
        common = ["ffmpeg", "-v", "error", "-ss", str(position), "-i", str(output), "-t", "6"]
        video = subprocess.check_output(common + ["-an", "-vf", "scale=1:1", "-pix_fmt", "gray", "-f", "rawvideo", "-"], timeout=30)
        pcm = array("f")
        pcm.frombytes(subprocess.check_output(common + ["-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"], timeout=30))
        pairs = marker_edges(video, pcm)
        if len(pairs) < 3 or any(abs(delta) > 0.4 for _, delta in pairs):
            raise RuntimeError("Missing/unmatched synchronized A/V markers")
        measurements.append({"windowSeconds": position, "pairs": len(pairs),
                             "offsetsMs": [delta * 1000 for _, delta in pairs]})
    offsets = [m["offsetsMs"][len(m["offsetsMs"]) // 2] for m in measurements]
    return {"markerWindows": measurements, "firstOffsetMs": offsets[0],
            "middleOffsetMs": offsets[len(offsets) // 2], "lastOffsetMs": offsets[-1],
            "driftMs": offsets[-1] - offsets[0],
            "maxAbsOffsetMs": max(abs(d) for m in measurements for d in m["offsetsMs"]),
            "measurementResolutionMs": {"video": 1000 / 15, "audio": 10}}


def inspect_dynamic(output, timeline):
    def at(event, source):
        return next(e["time"] for e in timeline if e["event"] == event and e["source"] == source) + 0.4

    checks = []
    for label, position in [("redShare", at("add", "screenA")), ("blueReplacement", at("add", "screenB")),
                            ("zeroAfterRemove", at("remove", "screenB"))]:
        pixel = subprocess.check_output(["ffmpeg", "-v", "error", "-ss", str(position), "-i", str(output),
                                        "-vf", "crop=64:64:10:10,scale=1:1", "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], timeout=15)
        if len(pixel) != 3:
            raise RuntimeError("Missing dynamic composition frame")
        r, g, b = pixel
        valid = ((r > 180 and g < 50 and b < 50) if label == "redShare" else
                 (b > 180 and r < 50 and g < 50) if label == "blueReplacement" else max(pixel) < 25)
        checks.append({"check": label, "timeSeconds": position, "rgb": list(pixel), "matches": valid})
        if not valid:
            raise RuntimeError("Stale/incorrect dynamic composition: " + str(checks[-1]))
    pcm = array("f")
    pcm.frombytes(subprocess.check_output(["ffmpeg", "-v", "error", "-ss", str(at("remove", "mic")),
                                        "-i", str(output), "-t", "0.2", "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"], timeout=15))
    rms = math.sqrt(sum(x*x for x in pcm) / len(pcm)) if pcm else 1
    if rms > 0.01:
        raise RuntimeError("Removed mic remained in the composition")
    return {"compositionChecks": checks, "removedMicRms": rms}


def inventory(root):
    plugins = {}
    for name in REQUIRED:
        factory = Gst.ElementFactory.find(name)
        if not factory:
            raise RuntimeError("Missing plugin: " + name)
        plugin = factory.get_plugin()
        plugins[name] = {"plugin": plugin.get_name(), "version": plugin.get_version()}
    usage = shutil.disk_usage(root)
    if usage.free < 256 * 1024 * 1024:
        raise RuntimeError("PoC requires at least 256 MiB free on output filesystem")
    return {"event": "inventory", "os": platform.freedesktop_os_release()["PRETTY_NAME"],
            "arch": platform.machine(), "python": platform.python_version(), "uid": os.getuid(),
            "gstreamer": Gst.version_string(), "plugins": plugins,
            "ffmpeg": subprocess.check_output(["ffmpeg", "-version"], text=True).splitlines()[0],
            "outputFreeBytes": usage.free, "configuredVideoKbps": 2000, "configuredAudioBps": 128000, "queueMaxBytesEach": QUEUE_BYTES,
            "cgroupMemoryMax": Path("/sys/fs/cgroup/memory.max").read_text().strip(),
            "cgroupCpuMax": Path("/sys/fs/cgroup/cpu.max").read_text().strip()}


def run_case(name, args):
    directory = args.output_dir / name
    raw, final = directory / "capture.mp4", directory / "final.mp4"
    directory_created = False
    delay = {"slow4": 4, "slow12": 12, "slow40": 40, "drain-timeout": 100}.get(name, 0)
    fixture = capture = resources = None
    descriptors = {}
    next_port = 42000
    timeline = []
    result = {"case": name, "writerDelayMs": delay, "initializationStage": "directory"}

    def add(source, start=True, drop_initial_ms=0):
        nonlocal next_port
        response = fixture.call("add", name=source, port=next_port)
        next_port += 2
        if "error" in response:
            return response
        descriptor = response["descriptor"]
        descriptor["fixtureDropInitialMs"] = drop_initial_ms
        capture.add(descriptor)
        descriptors[source] = descriptor
        timeline.append({"event": "add", "source": source, "time": capture.running_ns() / SECOND})
        if start:
            fixture.call("start", name=source, generation=descriptor["generation"])
            capture.ready(source)
        return response

    def remove(source):
        descriptor = descriptors.pop(source)
        capture.remove(source)
        response = fixture.call("remove", name=source, generation=descriptor["generation"])
        if not response.get("removed"):
            raise RuntimeError("Source removal not confirmed")
        timeline.append({"event": "remove", "source": source, "time": capture.running_ns() / SECOND})

    started = time.monotonic()
    try:
        directory.mkdir(exist_ok=False)
        directory_created = True
        if name == "disk-full":
            if not args.full_root or shutil.disk_usage(args.full_root).total > 128 * 1024:
                raise RuntimeError("disk-full needs a dedicated <=128 KiB tmpfs")
            raw = args.full_root / ("capture-" + str(time.monotonic_ns()) + ".mp4")
        result["initializationStage"] = "fixture"
        fixture = Fixture()
        fixture.open(args.rtp_fixture)
        result["fixture"] = fixture.version
        result["initializationStage"] = "writer"
        capture = Capture()
        capture.open(raw, delay)
        result["initializationStage"] = "sampler"
        resources = Resources(directory, capture.queues)
        resources.start()
        result["initializationStage"] = "complete"
        capture.play()
        if name.startswith("sync"):
            add("mic", start=False)
            add("marker", start=False)
            fixture.call("start", name="marker", generation=descriptors["marker"]["generation"], pairedMic=True)
            capture.ready("marker")
            capture.ready("mic")
            capture.wait(float(name.removeprefix("sync")))
        elif name == "late-keyframe":
            add("cameraB", drop_initial_ms=400)
            capture.wait(2)
        elif name == "complex-camera":
            add("cameraB")
            capture.wait(3)
        elif name == "zero":
            capture.wait(3)
        elif name == "readiness":
            add("cameraA", start=False)
            try:
                capture.ready("cameraA", timeout=0.5)
                raise RuntimeError("Missing source falsely became ready")
            except RuntimeError as error:
                if "Source readiness deadline" not in str(error):
                    raise
                result["missingSourceRejected"] = True
            remove("cameraA")
            add("cameraA")
            capture.wait(2)
        elif name == "dynamic":
            add("cameraA")
            add("mic")
            capture.wait(1)
            add("screenA")
            capture.wait(1)
            add("cameraB")
            capture.wait(1)
            remove("screenA")
            add("screenB")
            capture.wait(1)
            remove("cameraA")
            remove("mic")
            capture.wait(1)
            remove("cameraB")
            remove("screenB")
            capture.wait(1)
            add("cameraA")
            capture.wait(1)
            denied = fixture.call("add", name="privateCamera", port=45000)
            if denied.get("error") != "SOURCE_NOT_MAIN":
                raise RuntimeError("Fixture exported private input")
            stale = fixture.call("remove", name="cameraA", generation=1)
            if stale.get("error") != "STALE_SOURCE":
                raise RuntimeError("Old source callback closed a new generation")
            result.update(privateFixtureDenied=True, staleGenerationDenied=True)
        else:
            add("cameraA")
            add("mic")
            add("screenA")
            capture.wait(3)
        if name == "cancel":
            capture.cut_input(fixture)
            capture.close()
            result.update(status="expected-cancel")
            return result
        result.update(capture.stop(fixture, 0.01 if name == "drain-timeout" else 12))
        late = fixture.call("add", name="cameraB", port=45020)
        if late.get("error") != "INPUT_STOPPED":
            raise RuntimeError("Late start reopened stopped input")
        result["lateStartRejected"] = True
        if name == "drain-timeout":
            raise RuntimeError("Expected drain deadline was not exercised")
        capture.close()
        before = time.monotonic()
        subprocess.run(["ffmpeg", "-v", "error", "-xerror", "-i", str(raw), "-c", "copy", "-movflags", "+faststart", str(final)],
                       timeout=30, check=True, capture_output=True)
        with final.open("r+b") as file:
            os.fsync(file.fileno())
        result.update(inspect(final, result["inputCutSeconds"]), finalizeMs=(time.monotonic() - before) * 1000)
        if name.startswith("sync"):
            result.update(sync_markers(final, result["durationSeconds"]))
        if name == "dynamic":
            result.update(inspect_dynamic(final, timeline))
        result["status"] = "measured"
    except Exception as error:
        result.update(status="expected-error" if (name == "drain-timeout" and "Drain deadline" in str(error)) or (name == "disk-full" and "No space left" in str(error)) else "failed",
                      error=str(error))
    finally:
        # Each owned resource must get its closer even if another closer fails.
        # Keep the operation error; teardown errors are additional evidence.
        cleanup_errors = []

        def cleanup(resource, action):
            try:
                return action()
            except Exception as error:
                cleanup_errors.append({"resource": resource, "error": str(error)})
                return None

        result.update(writerCreated=capture is not None, fixtureCreated=fixture is not None,
                      samplerCreated=resources is not None, writerClosed=None, writerStopped=None,
                      fixtureStopped=None, samplerStopped=None)
        if capture is not None:
            cleanup("writer", capture.close)
            result["writerClosed"] = bool(capture.closed)
            if capture.pipeline is not None:
                writer_state = cleanup("writer-state", lambda: capture.pipeline.get_state(0)[1])
                result["writerStopped"] = None if writer_state is None else writer_state == Gst.State.NULL
            else:
                result["writerStopped"] = bool(capture.closed)
        fixture_code = None
        if fixture is not None:
            cleanup("fixture", fixture.close)
            if fixture.process is not None:
                fixture_code = cleanup("fixture-state", fixture.process.poll)
                result["fixtureStopped"] = fixture_code is not None
            else:
                result["fixtureStopped"] = True
        result["fixtureExitCode"] = fixture_code
        if resources is not None:
            metrics = cleanup("sampler", resources.close)
            if metrics is not None:
                result.update(metrics)
            result["samplerStopped"] = not resources.thread.is_alive()

        def partial_output():
            files = {}
            result["partialOutput"] = files
            if not directory_created:
                result["partialOutput"] = {"state": "not-inspected", "reason": "case-directory-not-owned"}
                return

            def inspect_file(label, path):
                files[label] = {"state": "unknown", "bytes": None}
                exists = path.exists()
                files[label].update(state="retained" if exists else "absent",
                                    bytes=path.stat().st_size if exists else 0)
                if exists and result.get("status") != "measured":
                    if result["writerStopped"] is True or capture is None:
                        path.unlink()
                        files[label]["state"] = "removed"
                    else:
                        files[label]["reason"] = "writer-stop-unconfirmed"

            for label, path in (("raw", raw), ("final", final)):
                cleanup("partial-" + label, lambda: inspect_file(label, path))
            if result.get("status") != "measured":
                result["partialBytes"] = files["raw"]["bytes"]
                result["partialRemoved"] = files["raw"]["state"] in ("removed", "absent")

        # A close failure invalidates any candidate output, even after verification.
        if cleanup_errors:
            result.setdefault("error", cleanup_errors[0]["error"])
            result["status"] = "failed"
        cleanup("partial-output", partial_output)
        if capture is not None:
            result.update(capture.stats)
        result.update(cleanupErrors=cleanup_errors,
                      timeline=timeline, elapsedSeconds=time.monotonic() - started)
        if cleanup_errors:
            result.setdefault("error", cleanup_errors[0]["error"])
            result["status"] = "failed"
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rtp-fixture", type=Path, default=Path("/opt/fixture/dynamic.mjs"))
    parser.add_argument("--output-dir", type=Path, required=True, help="New, dedicated attempt directory")
    parser.add_argument("--full-root", type=Path)
    parser.add_argument("--cases", default="zero,baseline,slow4,slow12,slow40,dynamic,readiness,late-keyframe,cancel,disk-full,drain-timeout,sync60")
    args = parser.parse_args()
    cases = args.cases.split(",")
    allowed = {"late-keyframe", "cancel", "disk-full", "slow40", "complex-camera", "zero", "baseline", "slow4", "slow12", "dynamic", "readiness", "drain-timeout", "sync8", "sync60", "sync300", "sync900"}
    if not cases or any(case not in allowed for case in cases) or len(set(cases)) != len(cases):
        parser.error("Choose unique, supported cases")
    args.output_dir.mkdir(parents=True, exist_ok=False)
    Gst.init(None)
    emit(**inventory(args.output_dir))
    results = []
    for case in cases:
        emit(event="case-start", case=case)
        result = run_case(case, args)
        results.append(result)
        (args.output_dir / "results.json").write_text(json.dumps(results, indent=2) + "\n")
        emit(**result)
        # Do not start another pipeline with an unconfirmed resource still alive.
        if result["status"] == "failed":
            break
    if any(result["status"] == "failed" for result in results):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
