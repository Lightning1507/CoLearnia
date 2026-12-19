"""Application-owned MAIN recorder. JSONL control on stdin/stdout, MP4 on fd 3.

Only the server supplies bounded loopback RTP descriptors. No auth/media payloads
or subprocess diagnostics are echoed. This entry never launches RTP fixtures.
"""
import json
import ctypes
import os
import signal
import time
import sys
from threading import Thread, Event
from recording_capture import Capture, Gst, SECOND

MAX_LINE = 64 * 1024
REQUIRED = ("rtpbin", "udpsrc", "rtpvp8depay", "rtpopusdepay", "vp8dec", "opusdec",
            "compositor", "audiomixer", "x264enc", "h264parse", "avenc_aac", "aacparse",
            "mp4mux", "fdsink", "videotestsrc", "audiotestsrc", "textoverlay", "cairooverlay", "aspectratiocrop")


def emit(**value):
    print(json.dumps(value), flush=True)


def main():
    Gst.init(None)
    if any(Gst.ElementFactory.find(name) is None for name in REQUIRED):
        raise RuntimeError("PLUGIN_UNAVAILABLE")
    if sys.argv[1:] == ["--preflight"]:
        emit(ready=True)
        return
    # The app is the only process owner. A killed/restarted Node process cannot
    # leave a recorder capturing into its replacement's scratch namespace.
    if len(sys.argv) != 3 or sys.argv[1] != "--parent-pid":
        raise RuntimeError("PROCESS_OWNER_REQUIRED")
    parent_pid = int(sys.argv[2])
    if ctypes.CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != parent_pid:
        raise RuntimeError("PROCESS_OWNER_LOST")
    capture = Capture()
    draining = None
    shutdown = Event()
    drain_started = Event()
    deadline_reported = Event()
    try:
        capture.open(None, 0, stream=True)
        capture.play()
        def health():
            while not shutdown.wait(0.5):
                with capture.gate:
                    expired = capture.capture_deadline is not None and time.monotonic() >= capture.capture_deadline
                    if expired:
                        capture.stopped = True
                if expired and not deadline_reported.is_set():
                    deadline_reported.set()
                    emit(event="deadline")
                if not drain_started.is_set():
                    try:
                        capture.check_bus()
                    except Exception:
                        emit(event="fault")
                        return
        Thread(target=health, daemon=True).start()
        # A decoded fallback buffer, not PLAYING, is the zero-source readiness gate.
        layout = capture.pipeline.get_by_name("layout").get_static_pad("src")
        def ready(_pad, _info):
            with capture.gate:
                capture.capture_deadline = time.monotonic() + 10800
            emit(event="capture-ready", captureStartedAt=int(time.time() * 1000))
            return Gst.PadProbeReturn.REMOVE
        capture.probes.append((layout, layout.add_probe(Gst.PadProbeType.BUFFER, ready)))
        for line in sys.stdin:
            if len(line) > MAX_LINE:
                raise RuntimeError("IPC_LIMIT")
            command = json.loads(line)
            request = command["id"]
            action = command["action"]
            if action == "add":
                descriptor = command["source"]
                name = descriptor["name"]
                if not name.replace("_", "").isalnum() or len(name) > 96:
                    raise RuntimeError("SOURCE_NAME")
                if len(capture.branches) >= 64 or name in capture.branches:
                    raise RuntimeError("SOURCE_LIMIT")
                capture.add(descriptor)
                branch = capture.branches[name]["bin"]
                branch.get_state(SECOND)
                emit(id=request, ok=True,
                     rtpPort=branch.get_by_name("ingress").get_property("port"),
                     rtcpPort=branch.get_by_name("control").get_property("port"))
                continue
            elif action == "participants":
                capture.set_participants(command["participants"])
            elif action == "remove":
                entry = capture.branches.get(command["name"])
                if entry and entry["descriptor"]["generation"] == command["generation"]:
                    capture.remove(command["name"])
                    capture.stats["sources"].pop(command["name"] + ":" + str(command["generation"]), None)
            elif action == "cut":
                with capture.gate:
                    capture.stopped = True
                emit(id=request, inputStopped=True)
                continue
            elif action == "drain":
                if not capture.stopped or draining:
                    raise RuntimeError("INVALID_DRAIN")
                drain_started.set()
                def drain():
                    Thread(target=lambda: capture.pipeline.send_event(Gst.Event.new_eos()), daemon=True).start()
                    message = capture.bus.timed_pop_filtered(30 * SECOND, Gst.MessageType.EOS | Gst.MessageType.ERROR)
                    emit(event="drained" if message and message.type == Gst.MessageType.EOS else "fault")
                draining = Thread(target=drain, daemon=True)
                draining.start()
            else:
                raise RuntimeError("INVALID_ACTION")
            capture.check_bus()
            emit(id=request, ok=True)
    finally:
        shutdown.set()
        if draining:
            draining.join(timeout=31)
        capture.close()


if __name__ == "__main__":
    try:
        main()
    except Exception:
        emit(event="fault")
        sys.exit(1)
