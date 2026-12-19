"""Shared SCRUM-122/123 capture pipeline; no authority or fixture launcher."""
import time
import math
from threading import Lock, Thread
import gi
gi.require_version('Gst', '1.0')
from gi.repository import Gst
from recording_stage import CANVAS, TILES, boxes, draw_stage, tone
SECOND = Gst.SECOND
QUEUE_BYTES = 8 * 1024 * 1024

def queue(name):
    return f"queue name={name} max-size-bytes={QUEUE_BYTES} max-size-buffers=60 max-size-time=2000000000"


class Capture:
    def __init__(self):
        self.pipeline = None
        self.queues = {}
        self.branches = {}
        self.tiles = {}
        self.participants = None
        self.stream = False
        self.gate = Lock()
        self.stopped = False
        self.stats = {"writerBuffers": 0, "writerBytes": 0, "writerWaitMs": 0, "sources": {}}
        self.closed = False
        self.probes = []
        self.capture_deadline = None
        self.stage_tiles = ()

    def open(self, output, delay_ms, stream=False):
        self.stream = stream
        self.participants = None
        self.tiles = {}
        self.capture_deadline = None
        self.stage_tiles = ()
        self.pipeline = Gst.parse_launch(
            "compositor name=layout background=black ignore-inactive-pads=true max-threads=2 "
            "! video/x-raw,width=1280,height=720,framerate=15/1 "
            f"! {queue('video_queue')} ! videoconvert " +
            ("! video/x-raw,format=BGRx ! cairooverlay name=stage ! videoconvert " if stream else "") +
            "! video/x-raw,format=I420 "
            "! x264enc speed-preset=ultrafast tune=zerolatency key-int-max=15 bitrate=2000 threads=1 "
            "! h264parse ! mux.video_0 "
            "audiomixer name=mix ignore-inactive-pads=true "
            "! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=1 "
            f"! {queue('audio_queue')} ! avenc_aac bitrate=128000 ! aacparse ! mux.audio_0 " +
            (f"mp4mux name=mux fragment-duration=1000 streamable=true ! {queue('write_queue')} ! fdsink name=output fd=3 sync=false " if stream else
             f"mp4mux name=mux ! {queue('write_queue')} ! filesink name=output sync=false ") +
            (f"videotestsrc name=background is-live=true pattern=solid-color foreground-color=0xff{CANVAS[1:]} " if stream else
             "videotestsrc name=background is-live=true pattern=black ") +
            "! video/x-raw,width=1280,height=720,framerate=15/1 " +
            ("! textoverlay name=empty_label font-desc=\"DejaVu Sans 16\" color=0xff617089 draw-shadow=false draw-outline=false "
             "valignment=center halignment=center ! layout. " if stream else "! layout. ") +
            "audiotestsrc name=silence is-live=true wave=silence "
            "! audio/x-raw,rate=48000,channels=1 ! mix."
        )
        if not stream:
            self.pipeline.get_by_name("output").set_property("location", str(output))
            self.pipeline.get_by_name("output").set_property("buffer-mode", "unbuffered")
        self.bus = self.pipeline.get_bus()
        self.queues = {name: self.pipeline.get_by_name(name) for name in ("video_queue", "audio_queue", "write_queue")}
        self.branches = {}
        self.gate = Lock()
        self.stopped = False
        self.stats = {"writerBuffers": 0, "writerBytes": 0, "writerWaitMs": 0, "sources": {}}
        self.delay_ms = delay_ms
        self.closed = False
        self.probes = []
        if stream:
            self.pipeline.get_by_name("stage").connect(
                "draw", lambda _overlay, context, _timestamp, _duration: draw_stage(context, self.stage_tiles))

        def writer(_pad, info):
            before = time.monotonic()
            time.sleep(delay_ms / 1000)
            self.stats["writerWaitMs"] += (time.monotonic() - before) * 1000
            self.stats["writerBuffers"] += 1
            self.stats["writerBytes"] += info.get_buffer().get_size()
            return Gst.PadProbeReturn.OK

        writer_pad = self.pipeline.get_by_name("output").get_static_pad("sink")
        self.probes.append((writer_pad, writer_pad.add_probe(Gst.PadProbeType.BUFFER, writer)))
        # A gate on every live producer, including fallback, establishes a cut
        # before EOS/drain. Never use mux.query_position() to acknowledge Stop.
        for name in ("background", "silence"):
            pad = self.pipeline.get_by_name(name).get_static_pad("src")
            self.probes.append((pad, pad.add_probe(Gst.PadProbeType.BUFFER, self.fallback_gate)))

    def fallback_gate(self, _pad, _info):
        with self.gate:
            return Gst.PadProbeReturn.OK if self.input_allowed() else Gst.PadProbeReturn.DROP

    def input_allowed(self):
        if self.capture_deadline is not None and time.monotonic() >= self.capture_deadline:
            self.stopped = True
        return not self.stopped

    def check_bus(self):
        error = self.bus.pop_filtered(Gst.MessageType.ERROR)
        if error:
            raise RuntimeError(error.src.get_path_string() + ": " + str(error.parse_error()))

    def play(self):
        self.pipeline.set_state(Gst.State.PLAYING)
        _, state, _ = self.pipeline.get_state(5 * SECOND)
        self.check_bus()
        if state != Gst.State.PLAYING:
            raise RuntimeError("Recorder startup deadline")
        self.started = time.monotonic()

    def running_ns(self):
        return self.pipeline.get_clock().get_time() - self.pipeline.get_base_time()

    def _remove_tile(self, participant_id):
        entry = self.tiles.pop(participant_id)
        entry["pad"].set_property("alpha", 0.0)
        entry["bin"].get_static_pad("src").unlink(entry["pad"])
        self.pipeline.get_by_name("layout").release_request_pad(entry["pad"])
        entry["bin"].set_state(Gst.State.NULL)
        self.pipeline.remove(entry["bin"])
        entry["probe_pad"].remove_probe(entry["probe"])
        self.queues.pop(entry["queue"], None)

    def set_participants(self, participants):
        # Metadata comes only from the server-authorized MAIN snapshot. It does
        # not open devices/RTP, and cannot reopen a stopped attempt.
        if self.stopped:
            return
        if not self.stream or not isinstance(participants, list) or len(participants) > 64:
            raise RuntimeError("ROSTER_LIMIT")
        wanted = {}
        for person in participants:
            if not isinstance(person, dict) or set(person) != {"participantId", "displayName", "callGeneration"}:
                raise RuntimeError("ROSTER_FIELDS")
            pid, name, generation = person["participantId"], person["displayName"], person["callGeneration"]
            if (not isinstance(pid, str) or len(pid) != 24 or any(c not in "0123456789abcdef" for c in pid)
                    or pid in wanted or not isinstance(name, str) or len(name) > 64
                    or type(generation) is not int or generation < 1):
                raise RuntimeError("ROSTER_VALUE")
            # Pango strings cannot contain NUL/control characters even when the
            # public account name is otherwise valid. Keep text, never markup.
            safe_name = "".join(c if ord(c) >= 32 and ord(c) != 127 else " " for c in name)
            wanted[pid] = {**person, "displayName": safe_name}
        for source_name, entry in list(self.branches.items()):
            descriptor = entry["descriptor"]
            person = wanted.get(descriptor.get("participantId"))
            if person is None or descriptor.get("callGeneration") != person["callGeneration"]:
                # Retire sockets/decoder/cache, not merely alpha=0. Node also
                # revokes its PlainTransport before granting a new audience.
                self.remove(source_name, relayout=False)
                self.stats["sources"].pop(source_name + ":" + str(descriptor["generation"]), None)
        for pid in list(self.tiles):
            if pid not in wanted or self.tiles[pid]["person"]["callGeneration"] != wanted[pid]["callGeneration"]:
                self._remove_tile(pid)
        self.participants = wanted
        self.layout()

    def _ensure_tile(self, pid, box, index):
        person = self.participants[pid]
        size = box[2:]
        if pid in self.tiles and self.tiles[pid]["size"] != size:
            self._remove_tile(pid)
        fresh = pid not in self.tiles
        if fresh:
            qname = "tile_queue_" + pid
            branch = Gst.parse_bin_from_description(
                f"videotestsrc name=tile_background is-live=true pattern=solid-color foreground-color=0xff{TILES[tone(index)][1:]} "
                f"! video/x-raw,width={size[0]},height={size[1]},framerate=15/1 "
                f"! videoconvert ! {queue(qname)}", False)
            # Expose only the bounded video queue, with no optional subtitle pads.
            branch.add_pad(Gst.GhostPad.new("src", branch.get_by_name(qname).get_static_pad("src")))
            branch.set_name("tile_" + pid)
            self.pipeline.add(branch)
            pad = self.pipeline.get_by_name("layout").request_pad_simple("sink_%u")
            if branch.get_static_pad("src").link(pad) != Gst.PadLinkReturn.OK:
                raise RuntimeError("ROSTER_LINK")
            probe_pad = branch.get_static_pad("src")
            probe = probe_pad.add_probe(Gst.PadProbeType.BUFFER, self.fallback_gate)
            self.tiles[pid] = {"bin": branch, "pad": pad, "person": person, "size": size,
                               "queue": qname, "probe_pad": probe_pad, "probe": probe}
            self.queues[qname] = branch.get_by_name(qname)
        entry = self.tiles[pid]
        entry["person"] = person
        # Names/avatar decoration are drawn after composition, including on video.
        source = entry["bin"].get_by_name("tile_background")
        source.set_property("foreground-color", int('ff' + TILES[tone(index)][1:], 16))
        if fresh:
            entry["bin"].sync_state_with_parent()

    def add(self, descriptor):
        name = descriptor["name"]
        if descriptor["scope"] != "MAIN" or descriptor["ip"] != "127.0.0.1" or self.stopped:
            raise RuntimeError("Recorder rejects non-MAIN or stopped input")
        if self.stream and self.participants is not None:
            person = self.participants.get(descriptor.get("participantId"))
            if person is None or descriptor.get("callGeneration") != person["callGeneration"]:
                raise RuntimeError("Recorder rejects a source outside its MAIN roster generation")
        params = descriptor["rtpParameters"]
        codec, = params["codecs"]
        encoding, = params["encodings"]
        audio = descriptor["kind"] == "audio"
        if codec["mimeType"].lower() != ("audio/opus" if audio else "video/vp8"):
            raise RuntimeError("Unsupported fixture codec")
        caps = (f"application/x-rtp,media={'audio' if audio else 'video'},"
                f"encoding-name={'OPUS' if audio else 'VP8'},clock-rate={int(codec['clockRate'])},"
                f"payload={int(codec['payloadType'])},ssrc=(uint){int(encoding['ssrc'])}")
        qname = f"q_{name}_{descriptor['generation']}"
        size = ("width=1280,height=720" if descriptor.get("sourceKind") == "SCREEN" else "width=640,height=360") if self.stream else "width=320,height=240"
        camera = self.stream and not audio and descriptor.get("sourceKind") != "SCREEN"
        tail = ("rtpopusdepay ! identity name=encoded ! opusdec ! audioconvert ! audioresample "
                "! audio/x-raw,rate=48000,channels=1" if audio else
                "rtpvp8depay ! identity name=encoded ! vp8dec threads=1 ! videoconvert " +
                ("! aspectratiocrop name=camera_crop aspect-ratio=16/9 ! videoscale add-borders=false " if camera else
                 "! videoscale add-borders=true ") + f"! video/x-raw,{size},pixel-aspect-ratio=1/1")
        branch = Gst.parse_bin_from_description(
            "rtpbin name=rtp latency=100 "
            f"udpsrc name=ingress address=127.0.0.1 port={descriptor['rtpPort']} caps=\"{caps}\" ! rtp.recv_rtp_sink_0 "
            f"udpsrc name=control address=127.0.0.1 port={descriptor['rtcpPort']} caps=application/x-rtcp ! rtp.recv_rtcp_sink_0 "
            f"capsfilter name=decoder_input caps=\"{caps}\" ! {tail} ! identity name=decoded ! {queue(qname)}", False,
        )
        branch.add_pad(Gst.GhostPad.new("src", branch.get_by_name(qname).get_static_pad("src")))

        def receive_pad(_rtp, pad):
            if pad.get_name().startswith("recv_rtp_src_0_"):
                destination = branch.get_by_name("decoder_input").get_static_pad("sink")
                if not destination.is_linked():
                    pad.link(destination)

        handler = branch.get_by_name("rtp").connect("pad-added", receive_pad)
        branch.set_name(name + "_" + str(descriptor["generation"]))
        record = {"buffers": 0, "firstPtsNs": None, "lastPtsNs": None, "readyMs": None,
                  "rtpPackets": 0, "droppedAfterCut": 0, "keyframes": 0, "droppedBeforeReady": 0, "generation": descriptor["generation"]}
        admitted = time.monotonic()
        entry = {"bin": branch, "descriptor": descriptor, "allowed": True, "record": record}

        def ingress(_pad, _info):
            with self.gate:
                if not self.input_allowed() or not entry["allowed"]:
                    record["droppedAfterCut"] += 1
                    return Gst.PadProbeReturn.DROP
                record["rtpPackets"] += 1
                if (time.monotonic() - admitted) * 1000 < descriptor.get("fixtureDropInitialMs", 0):
                    record["droppedBeforeReady"] += 1
                    return Gst.PadProbeReturn.DROP
            return Gst.PadProbeReturn.OK

        def decoded(_pad, info):
            with self.gate:
                if not self.input_allowed() or not entry["allowed"]:
                    return Gst.PadProbeReturn.DROP
                buffer = info.get_buffer()
                record["buffers"] += 1
                if record["firstPtsNs"] is None:
                    record["firstPtsNs"] = buffer.pts
                    record["readyMs"] = (time.monotonic() - admitted) * 1000
                record["lastPtsNs"] = buffer.pts
            return Gst.PadProbeReturn.OK

        def encoded(_pad, info):
            if not audio and not info.get_buffer().has_flags(Gst.BufferFlags.DELTA_UNIT):
                record["keyframes"] += 1
            return Gst.PadProbeReturn.OK

        probes = []
        for element_name, callback in (("ingress", ingress), ("encoded", encoded), ("decoded", decoded)):
            pad = branch.get_by_name(element_name).get_static_pad("src")
            probes.append((pad, pad.add_probe(Gst.PadProbeType.BUFFER, callback)))
        entry.update(probes=probes, handler=handler, queue=qname)
        self.pipeline.add(branch)
        aggregator = self.pipeline.get_by_name("mix" if audio else "layout")
        pad = aggregator.request_pad_simple("sink_%u")
        if branch.get_static_pad("src").link(pad) != Gst.PadLinkReturn.OK:
            raise RuntimeError("Could not link dynamic source")
        entry.update(pad=pad, aggregator=aggregator)
        self.branches[name] = entry
        self.stats["sources"][name + ":" + str(descriptor["generation"])] = record
        self.queues[qname] = branch.get_by_name(qname)
        branch.sync_state_with_parent()
        self.layout()

    def layout(self):
        videos = {name: e for name, e in self.branches.items() if e["descriptor"]["kind"] == "video"}
        screen = next((name for name in videos if name.startswith("screen") or name == "marker"), None)
        if self.stream and self.participants is not None:
            ids = sorted(self.participants)
            eligible = {name: entry for name, entry in videos.items()
                        if entry["descriptor"].get("participantId") in self.participants
                        and entry["descriptor"].get("callGeneration") == self.participants[entry["descriptor"]["participantId"]]["callGeneration"]}
            screen = next((name for name in eligible if name.startswith("screen") or name == "marker"), None)
            count = len(ids)
            positions = boxes(count, bool(screen))
            def rect(index):
                return tuple(round(value) for value in positions[index])
            def place(pad, box, layer):
                for prop, value in zip(("xpos", "ypos", "width", "height"), box):
                    pad.set_property(prop, value)
                pad.set_property("zorder", layer)
                pad.set_property("alpha", 1.0)
                pad.set_property("sizing-policy", 1)
            for index, pid in enumerate(ids):
                box = rect(index)
                self._ensure_tile(pid, box, index)
                place(self.tiles[pid]["pad"], box, 1)
            cameras = {}
            for name, entry in videos.items():
                entry["pad"].set_property("alpha", 0.0)
                if name not in eligible:
                    continue
                if name == screen:
                    place(entry["pad"], (16, 24, 1016 if count else 1248, 672), 2)
                    continue
                pid = entry["descriptor"].get("participantId")
                if pid in self.participants and (pid not in cameras or entry["descriptor"]["generation"] > cameras[pid]["descriptor"]["generation"]):
                    cameras[pid] = entry
            for pid, entry in cameras.items():
                x, y, width, height = rect(ids.index(pid))
                crop = entry["bin"].get_by_name("camera_crop")
                if crop:
                    Gst.util_set_object_arg(crop, "aspect-ratio", f"{width}/{height}")
                place(entry["pad"], (x, y, width, height), 2)
                # The camera was center-cropped to this box before scaling.
                # Fill reverses the intermediate fixed decoder caps, like object-fit:cover.
                entry["pad"].set_property("sizing-policy", 0)
            self.stage_tiles = tuple((index, rect(index), self.participants[pid]["displayName"],
                                      cameras[pid]["record"] if pid in cameras else None)
                                     for index, pid in enumerate(ids))
            self.pipeline.get_by_name("empty_label").set_property("text", "" if count or screen else "Chưa có người ở Phòng chung")
            return
        cameras = sorted((name for name in videos if name != screen),
                         key=lambda name: videos[name]["descriptor"].get("participantId", name))
        for name, entry in videos.items():
            pad = entry["pad"]
            if name == screen:
                x, y, w, h = 0, 0, (960 if cameras else 1280), 720
            else:
                index = cameras.index(name)
                if not self.stream:
                    x, y, w, h = ((960, index * 240, 320, 240) if screen else
                                  ((index % 2) * 640, (index // 2) * 360, 640, 360))
                else:
                    columns = max(1, math.ceil(math.sqrt(len(cameras))))
                    rows = max(1, math.ceil(len(cameras) / columns))
                    tile_height = max(1, 720 // len(cameras))
                    x, y, w, h = ((960, index * tile_height, 320, tile_height) if screen else
                                  ((index % columns) * (1280 // columns), (index // columns) * (720 // rows), 1280 // columns, 720 // rows))
            for prop, value in (("xpos", x), ("ypos", y), ("width", w), ("height", h), ("zorder", 1)):
                pad.set_property(prop, value)
            if self.stream:
                pad.set_property("sizing-policy", 1)

    def remove(self, name, relayout=True):
        entry = self.branches.pop(name)
        with self.gate:
            entry["allowed"] = False
        # Alpha removes the cached compositor frame as well as future input.
        if entry["descriptor"]["kind"] == "video":
            entry["pad"].set_property("alpha", 0.0)
        entry["bin"].get_static_pad("src").unlink(entry["pad"])
        entry["aggregator"].release_request_pad(entry["pad"])
        entry["bin"].set_state(Gst.State.NULL)
        self.pipeline.remove(entry["bin"])
        entry["bin"].get_by_name("rtp").disconnect(entry["handler"])
        for pad, probe in entry["probes"]:
            pad.remove_probe(probe)
        self.queues.pop(entry["queue"], None)
        if relayout:
            self.layout()

    def wait(self, seconds):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.check_bus()
            time.sleep(min(0.02, max(0, deadline - time.monotonic())))

    def ready(self, name, timeout=3):
        deadline = time.monotonic() + timeout
        while not self.branches[name]["record"]["buffers"]:
            self.check_bus()
            if time.monotonic() >= deadline:
                raise RuntimeError("Source readiness deadline: " + name + " " + str(self.branches[name]["record"]))
            time.sleep(0.01)

    def cut_input(self, fixture):
        stop_requested = time.monotonic()
        with self.gate:
            self.stopped = True
            input_cut_ns = self.running_ns()
            self.cut_counts = {name: e["record"]["buffers"] for name, e in self.branches.items()}
        self.stats.update(inputCutSeconds=input_cut_ns / SECOND, inputStopped=False, eos=False)
        result = fixture.call("stop")
        if not result.get("inputStopped") or result["heldSources"]:
            raise RuntimeError("Source owner did not confirm input stopped")
        acknowledged = time.monotonic()
        self.stats.update(inputStopped=True, inputStopAckMs=(acknowledged - stop_requested) * 1000)
        return stop_requested

    def stop(self, fixture, drain_seconds):
        stop_requested = self.cut_input(fixture)
        stopped_counts = self.cut_counts
        # EOS may block behind the writer. Keep that work outside input ACK.
        eos = Thread(target=lambda: self.pipeline.send_event(Gst.Event.new_eos()), daemon=True)
        eos.start()
        message = self.bus.timed_pop_filtered(int(drain_seconds * SECOND), Gst.MessageType.EOS | Gst.MessageType.ERROR)
        if not message:
            raise RuntimeError("Drain deadline after confirmed input stop")
        if message.type == Gst.MessageType.ERROR:
            raise RuntimeError(message.parse_error()[0].message)
        if stopped_counts != {name: e["record"]["buffers"] for name, e in self.branches.items()}:
            raise RuntimeError("Decoded input advanced after cut")
        self.stats.update(stopToEosMs=(time.monotonic() - stop_requested) * 1000,
                          eos=True, inputStopped=True)
        return self.stats

    def close(self):
        if self.closed:
            return
        with self.gate:
            self.stopped = True
        if self.pipeline is None:
            self.closed = True
            return
        self.pipeline.set_state(Gst.State.NULL)
        if self.pipeline.get_state(3 * SECOND)[1] != Gst.State.NULL:
            raise RuntimeError("Writer did not reach NULL")
        if hasattr(self, "cut_counts") and self.cut_counts != {name: e["record"]["buffers"] for name, e in self.branches.items()}:
            raise RuntimeError("Input advanced after acknowledged cut")
        for name in list(self.branches):
            self.remove(name)
        for pid in list(self.tiles):
            self._remove_tile(pid)
        for pad, probe in self.probes:
            pad.remove_probe(probe)
        self.probes.clear()
        self.queues.clear()
        self.stage_tiles = ()
        self.closed = True
