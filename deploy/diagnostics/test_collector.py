import http.client
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import collector


SCHEMA = {"events": ["client_error"], "fields": ["code", "reason"]}
SESSION = "1234abcd-1111-4abc-8abc-123456789abc"
EVENT = dict(event="client_error", camera=1, ts=1700000000000, code=-40406)
BATCH = dict(session=SESSION, batch=0, events=[EVENT])


class CollectorTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "batches.sqlite3"
        self.server = collector.Collector(self.path, SCHEMA, 0)
        self.addCleanup(self.server.server_close)

    def send(self, body=BATCH, path="/tapo/v1", method="POST", **headers):
        conn = http.client.HTTPConnection(*self.server.server_address, timeout=3)
        headers.setdefault("Content-Type", "application/json; charset=utf-8")
        try:
            conn.request(method, path, body if isinstance(body, bytes) else json.dumps(body), headers)
            self.server.handle_request()
            response = conn.getresponse()
            self.assertEqual(response.read(), b"")
            return response.status
        finally:
            conn.close()

    def cli(self, *args, ok=True):
        result = subprocess.run(
            [sys.executable, "-IB", collector.__file__, *args],
            env=dict(os.environ, TAPO_DIAGNOSTICS_DIR=str(self.path.parent)),
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        return [json.loads(line) for line in result.stdout.splitlines()]

    def test_write_only(self):
        self.assertEqual(self.server.server_address[0], "127.0.0.1")
        for method in ["GET", "DELETE", "OPTIONS"]:
            self.assertEqual(self.send(method=method), 405)
        self.assertEqual(self.send(path="/tapo/v1?read=all"), 404)
        self.assertEqual(self.send(**{"Content-Type": "text/plain"}), 415)
        self.assertEqual(self.send(**{"Content-Length": str(collector.BODY_LIMIT + 1)}), 413)
        self.assertEqual(self.cli("list"), [])

    def test_invalid_data_never_stored(self):
        for body in [
            b"null", b"{", b"\xff", b'{"a":1,"a":2}', dict(BATCH, session=SESSION.replace("4abc-", "1abc-")),
            dict(BATCH, batch=-1), dict(BATCH, batch=True), dict(BATCH, batch=100001),
            dict(BATCH, events=[]), dict(BATCH, events=[EVENT] * 129), dict(BATCH, alias="name"),
        ]:
            self.assertEqual(self.send(body), 400)
        for extra in [
            dict(event="unknown"), dict(event=[]), dict(camera=-1), dict(camera=100001), dict(ts=False),
            dict(code={}), dict(code=[]), dict(code="secret"), dict(code=1.5), dict(code=True),
            dict(code=2**53), dict(alias=1234), dict(ts=-1),
        ]:
            self.assertEqual(self.send(dict(BATCH, events=[EVENT, dict(EVENT, **extra)])), 400)
        self.assertEqual(self.cli("list"), [])

    def test_retries_and_local_read(self):
        self.assertEqual(self.send(dict(BATCH, batch=100000, events=[EVENT] * 128)), 204)
        self.assertEqual(self.send(), 204)
        self.assertEqual(self.send(dict(BATCH, session=SESSION.upper())), 204)
        self.assertEqual(self.send(dict(BATCH, events=[dict(EVENT, reason=1)])), 409)
        self.assertEqual(self.cli("list")[0]["batches"], 2)
        batches = self.cli("read", SESSION[:8])
        self.assertEqual([b["batch"] for b in batches], [0, 100000])
        self.assertEqual(batches[0]["events"], [EVENT])
        self.assertGreater(batches[0]["received"], EVENT["ts"])
        self.assertEqual(self.send(dict(BATCH, session=SESSION.replace("-1111-", "-2222-"))), 204)
        self.cli("read", SESSION[:8], ok=False)
        self.assertEqual(self.cli("read", SESSION), batches)

    def test_limits_and_expiry(self):
        self.assertEqual(self.send(), 204)
        with patch.object(collector, "SESSION_LIMIT", 1):
            self.assertEqual(self.send(), 204)
            self.assertEqual(self.send(dict(BATCH, batch=1)), 429)
        self.server.db.execute("PRAGMA max_page_count=1")
        self.assertEqual(self.send(dict(BATCH, batch=2, events=[EVENT] * 128)), 507)
        self.assertEqual(self.send(), 204)
        with patch.object(collector, "now_ms", return_value=collector.now_ms() + collector.RETENTION_MS + 1):
            self.server.next_cleanup = 0
            self.server.service_actions()
        self.assertEqual(self.cli("list"), [])

    @patch.object(collector, "MAX_PEERS", 2)
    @patch.object(collector.time, "monotonic", return_value=100)
    def test_request_burst_refill_and_bounded_peers(self, clock):
        peer = {"X-Tapo-Peer": "192.0.2.10"}
        for _ in range(30):
            self.assertEqual(self.send(**peer), 204)
        self.assertEqual(self.send(**peer, **{"X-Forwarded-For": "192.0.2.11"}), 429)
        self.assertEqual(self.send(**{"X-Tapo-Peer": "2001:db8::1"}), 204)
        clock.return_value += 3
        for _ in range(5):
            self.assertEqual(self.send(b"null", **peer), 400)
        self.assertEqual(self.send(**peer), 429)
        self.assertEqual(self.send(**{"X-Tapo-Peer": "192.0.2.12"}), 204)
        self.assertEqual(len(self.server.peers), 2)
        self.assertEqual(self.send(**peer), 429)
        self.assertNotIn(b"192.0.2.10", self.path.read_bytes())

    @patch.object(collector.time, "monotonic", return_value=100)
    def test_session_limit_allows_existing_uploads(self, clock):
        peer = {"X-Tapo-Peer": "2001:db8::1"}
        for i in range(10):
            self.assertEqual(self.send(dict(BATCH, session=f"{i:08x}" + SESSION[8:]), **peer), 204)
        self.assertEqual(self.send(**{"X-Tapo-Peer": "2001:db8:0:0:0:0:0:1"}), 429)
        self.assertEqual(self.send(dict(BATCH, session="00000000" + SESSION[8:], batch=1), **peer), 204)
        self.assertEqual(self.send(dict(BATCH, session="ffffffff" + SESSION[8:])), 204)
        clock.return_value += 60
        self.assertEqual(self.send(**peer), 204)


if __name__ == "__main__":
    unittest.main()
