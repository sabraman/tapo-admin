import json
import unittest
from pathlib import Path

from summarize import summarize


SCHEMA = json.loads((Path(__file__).resolve().parents[2] / "src/shared/diagnostic-schema.json").read_text())


def batch(number, *events):
    rows = []
    for camera, name, fields in events:
        if name not in SCHEMA["events"] or fields.keys() - set(SCHEMA["fields"]):
            raise ValueError("Unknown event or field in fixture")
        rows.append(dict(ts=1700000000000, camera=camera, event=name, **fields))
    return json.dumps(dict(session="session-not-for-display", batch=number, events=rows))


class SummaryTest(unittest.TestCase):
    def test_isolates_cameras_and_reports_missing_frame(self):
        first = batch(0,
            (0, "session_start", dict(version=205, os=2, arch=2, transport=1)),
            (0, "runtime", dict(lagMs=3, active=2)),
            (3, "relay_alloc", dict(status=200, ms=50)),
            (3, "relay_http", dict(status=500, ms=66)),
            (3, "relay_end", dict(reason=3, status=500)),
            (3, "relay_retry", dict(retryMs=2300)),
            (3, "camera_state", dict(status=6, reconnects=5, code=500)),
            (1, "relay_video", dict(ms=400)),
            (1, "relay_keyframe", dict(ms=670)),
            (1, "client_first_bytes", dict(transport=1, quality=1, elapsedMs=450)),
            (1, "client_stall", dict(transport=1, quality=1, stallMs=10080)),
            (1, "client_fallback", dict(transport=1, quality=1, reason=6)))
        last = batch(2,
            (0, "runtime", dict(lagMs=30, active=1)),
            (1, "relay_ffmpeg_start", dict(kind=1)),
            (1, "relay_ffmpeg_output", dict(kind=1, ms=504)),
            (1, "relay_ffmpeg_exit", dict(kind=1, code=0, intended=1)),
            (1, "client_first_frame", dict(transport=2, quality=1, elapsedMs=600)))
        text = "\n".join(summarize([first, last]))
        self.assertNotIn("session-not-for-display", text)
        self.assertIn("gaps=1 cameras=2", text)
        self.assertIn("App 0.2.5  Windows/x64", text)
        self.assertIn("lagMs=30", text)
        one, three = text.split("Camera 3")
        self.assertIn("video=1@400ms keyframe=1@670ms", one)
        self.assertIn("firstOutput=1@504ms unexpectedExitCodes=-", one)
        self.assertRegex(one, "WebCodecs/grid .*firstFrame=missing")
        self.assertIn("stalls=1 maxStallMs=10080", one)
        self.assertIn("fallbacks=decode(1)", one)
        self.assertRegex(one, "MJPEG/grid .*firstFrame=1@600ms")
        self.assertIn("retries=1 reconnects=5 cloudHTTP=200(1) relayHTTP=500(1)", three)
        self.assertIn("samples=error(1)", three)
        self.assertIn("firstFrame=unknown", three)

    def test_multiple_attempts_and_missing_server_data(self):
        text = "\n".join(summarize([batch(7,
            (5, "relay_start", dict(waitMs=90)),
            (5, "relay_start", dict(waitMs=5)),
            (5, "relay_http", dict(status=404)),
            (5, "relay_http", dict(status=404)),
            (5, "relay_ffmpeg_exit", dict(kind=2, code=-1, intended=0)),
            (5, "client_error", dict(transport=3, quality=2, reason=10)))]))
        self.assertIn("waitMs=90", text)
        self.assertIn("relayHTTP=404(2)", text)
        self.assertIn("unexpectedExitCodes=-1(1)", text)
        self.assertIn("errors=MSE-setup(1)", text)

    def test_quiet_cameras_do_not_look_like_missing_video(self):
        text = "\n".join(summarize([batch(0,
            (3, "camera_state", dict(status=0, subscribers=0, audioSubscribers=0)),
            (4, "camera_state", dict(status=1, subscribers=1, audioSubscribers=0)))]))
        self.assertNotIn("Camera 3", text)
        self.assertIn("Camera 4", text)

    def test_rejects_empty_mixed_or_reordered_batches(self):
        for rows in [[], [batch(3), batch(2)], [batch(1), batch(2).replace("session-", "other-")]]:
            with self.assertRaises(ValueError):
                list(summarize(rows))
