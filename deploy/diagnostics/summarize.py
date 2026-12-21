#!/usr/bin/env python3
"""Summarize one session from collector.py read, without printing raw events or IDs."""

import json
import sys
from collections import Counter, defaultdict


# Keep these in sync with RelayEnd, FfmpegKind, and VideoIssue in the app.
RELAY_END = dict(enumerate((
    "intended", "remote", "cloud", "HTTP", "control", "socket-timeout", "video-timeout",
    "transport", "encrypted", "no-credentials", "allocation-timeout", "unexpected",
)))
VIDEO_ISSUE = dict(enumerate((
    "socket", "missing-track", "missing-config", "unsupported", "reader", "decode", "draw",
    "stalled", "jpeg", "MSE-setup", "MSE-append", "playback", "HTTP-fallback", "WebCodecs-unavailable",
), 1))
TRANSPORT = {1: "WebCodecs", 2: "MJPEG", 3: "MSE"}
QUALITY = {1: "grid", 2: "HD"}
FFMPEG = {1: "JPEG", 2: "fMP4", 3: "audio"}
STATES = dict(enumerate(("idle", "connecting", "streaming", "reconnecting", "offline", "encrypted", "error")))
OS = {1: "macOS", 2: "Windows", 3: "Linux"}
ARCH = {1: "arm64", 2: "x64"}


class Stats:
    def __init__(self):
        self.count = Counter()
        self.peak = {}
        self.codes = defaultdict(Counter)

    def add(self, event):
        name = event["event"]
        self.count[name] += 1
        for field, value in event.items():
            if type(value) is int:
                key = name, field
                self.peak[key] = max(value, self.peak.get(key, value))
                if field in ("status", "reason", "code"):
                    self.codes[key][value] += 1

    def maximum(self, name, field):
        return self.peak.get((name, field), "-")

    def breakdown(self, name, field, labels=None):
        codes = self.codes[name, field]
        return ",".join(f"{(labels or {}).get(code, code)}({n})" for code, n in sorted(codes.items())) or "-"

    def timing(self, name, field="ms"):
        if not self.count[name]:
            return "missing"
        return f"{self.count[name]}@{self.maximum(name, field)}ms"


class Camera(Stats):
    def __init__(self):
        super().__init__()
        self.ffmpeg = defaultdict(Stats)
        self.clients = defaultdict(Stats)
        self.inactive = True

    def add(self, event):
        super().add(event)
        name = event["event"]
        if name != "camera_state" or event.get("subscribers", 1) or event.get("audioSubscribers", 0):
            self.inactive = False
        if name.startswith("relay_ffmpeg_"):
            group = self.ffmpeg[FFMPEG.get(event.get("kind"), "unknown")]
            group.add(event)
            if name == "relay_ffmpeg_exit" and event.get("intended") == 0:
                group.add(dict(event, event="unexpected_exit"))
        elif name.startswith("client_"):
            transport = TRANSPORT.get(event.get("transport"), "unknown")
            quality = QUALITY.get(event.get("quality"), "unknown")
            self.clients[transport, quality].add(event)

    def report(self, number):
        yield (f"Camera {number}  starts={self.count['relay_start']} retries={self.count['relay_retry']} "
               f"reconnects={self.maximum('camera_state', 'reconnects')} "
               f"cloudHTTP={self.breakdown('relay_alloc', 'status')} relayHTTP={self.breakdown('relay_http', 'status')}")
        if self.count["camera_state"]:
            yield (f"  samples={self.breakdown('camera_state', 'status', STATES)} "
                   f"lastErrorHTTP={self.breakdown('camera_state', 'code')} "
                   f"maxVideoAgeMs={self.maximum('camera_state', 'videoAgeMs')}")
        yield (f"  ends={self.breakdown('relay_end', 'reason', RELAY_END)} "
               f"codes={self.breakdown('relay_end', 'code')} maxRetryMs={self.maximum('relay_retry', 'retryMs')} "
               f"wsPressure={self.count['ws_pressure']}")
        stages = ("alloc", "tcp", "tls", "first_byte", "first_part", "video", "keyframe")
        yield (f"  waitMs={self.maximum('relay_start', 'waitMs')} " +
               " ".join(f"{stage}={self.timing('relay_' + stage)}" for stage in stages))
        for kind, proc in sorted(self.ffmpeg.items()):
            yield (f"  FFmpeg {kind}  starts={proc.count['relay_ffmpeg_start']} "
                   f"firstOutput={proc.timing('relay_ffmpeg_output')} "
                   f"unexpectedExitCodes={proc.breakdown('unexpected_exit', 'code')}")
        if not self.clients:
            yield "  firstFrame=unknown (no client reports)"
        for (transport, quality), client in sorted(self.clients.items()):
            yield (f"  {transport}/{quality}  firstBytes={client.timing('client_first_bytes', 'elapsedMs')} "
                   f"decoder={client.timing('client_decoder_ready', 'elapsedMs')} "
                   f"firstFrame={client.timing('client_first_frame', 'elapsedMs')} "
                   f"resets={client.count['client_reset']} closes={client.breakdown('client_ws_close', 'code')}")
            yield (f"    stalls={client.count['client_stall']} maxStallMs={client.maximum('client_stall', 'stallMs')} "
                   f"errors={client.breakdown('client_error', 'reason', VIDEO_ISSUE)} "
                   f"fallbacks={client.breakdown('client_fallback', 'reason', VIDEO_ISSUE)}")


def summarize(lines):
    cameras = defaultdict(Camera)
    runtime = Stats()
    session = None
    batches = gaps = 0
    previous = None
    for line in lines:
        batch = json.loads(line)
        if not isinstance(batch["session"], str) or type(batch["batch"]) is not int:
            raise ValueError()
        if session is None:
            session = batch["session"]
        if batch["session"] != session or (previous is not None and batch["batch"] <= previous):
            raise ValueError()
        if previous is not None:
            gaps += batch["batch"] - previous - 1
        previous = batch["batch"]
        batches += 1
        for event in batch["events"]:
            number = event["camera"]
            if type(number) is not int or not isinstance(event["event"], str):
                raise ValueError()
            if number == 0:
                runtime.add(event)
            else:
                cameras[number].add(event)
    if not batches:
        raise ValueError()
    yield f"Batches={batches} gaps={gaps} cameras={len(cameras)}  Timings show count@maximum"
    if runtime.count["session_start"]:
        os_name = OS.get(runtime.maximum("session_start", "os"), "unknown")
        arch = ARCH.get(runtime.maximum("session_start", "arch"), "unknown")
        version = runtime.maximum("session_start", "version")
        if type(version) is int:
            version = f"{version // 10000}.{version // 100 % 100}.{version % 100}"
        grid = TRANSPORT.get(runtime.maximum("session_start", "transport"), "unknown")
        yield f"App {version}  {os_name}/{arch} grid={grid} FFmpeg={runtime.maximum('session_start', 'ffmpeg')}"
    if runtime.count["runtime"]:
        fields = ("active", "streaming", "waiting", "failed", "lagMs", "rssMB", "cpuPct")
        yield "Runtime peaks  " + " ".join(f"{key}={runtime.maximum('runtime', key)}" for key in fields)
    dormant = sum(c.inactive for c in cameras.values())
    if dormant:
        yield f"Only inactive samples, omitted from details={dormant}"
    for number, camera in sorted(cameras.items()):
        if not camera.inactive:
            yield from camera.report(number)


if __name__ == "__main__":
    try:
        for output in summarize(sys.stdin):
            print(output)
    except (ValueError, KeyError, TypeError, RecursionError):
        raise SystemExit("Expected ordered JSON lines from collector.py read for one session.") from None
