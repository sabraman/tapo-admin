#!/usr/bin/env python3
"""Loopback-only diagnostics sink. Only local operators can list or read batches."""

import argparse
import json
import os
import re
import sqlite3
import time
from collections import OrderedDict, deque
from http.server import BaseHTTPRequestHandler, HTTPServer
from ipaddress import ip_address
from pathlib import Path

BODY_LIMIT = 96 * 1024
SESSION_LIMIT = 30 * 1024**2
DB_LIMIT = 512 * 1024**2
RETENTION_MS = 7 * 86400 * 1000
MAX_SAFE = 2**53 - 1
MAX_PEERS = 4096
REQUEST_BURST = 30
REQUESTS_PER_MINUTE = 100
SESSIONS_PER_MINUTE = 10
UUID4 = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}", re.I)


def now_ms():
    return time.time_ns() // 1_000_000


def unique_keys(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate key")
    return obj


def integer(value, low=0, high=100000):
    return type(value) is int and low <= value <= high


def validate(raw, names, fields):
    batch = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_keys)
    if not isinstance(batch, dict) or batch.keys() != {"session", "batch", "events"}:
        raise ValueError()
    session = batch["session"]
    if not isinstance(session, str) or not UUID4.fullmatch(session) or not integer(batch["batch"]):
        raise ValueError()
    batch["session"] = session.lower()
    events = batch["events"]
    if not isinstance(events, list) or not 1 <= len(events) <= 128:
        raise ValueError()
    for event in events:
        if not isinstance(event, dict):
            raise ValueError()
        name = event.get("event")
        if not isinstance(name, str) or name not in names:
            raise ValueError()
        if not integer(event.get("ts"), 0, MAX_SAFE) or not integer(event.get("camera")):
            raise ValueError()
        for key in event.keys() - {"event", "ts", "camera"}:
            if key not in fields or not integer(event[key], -MAX_SAFE, MAX_SAFE):
                raise ValueError()
    return batch


def database(path):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(path)
    db.execute("PRAGMA secure_delete=ON")
    page_size = db.execute("PRAGMA page_size").fetchone()[0]
    db.execute(f"PRAGMA max_page_count={DB_LIMIT // page_size}")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS batches (
            session TEXT NOT NULL, batch INTEGER NOT NULL, received INTEGER NOT NULL,
            payload BLOB NOT NULL, PRIMARY KEY (session, batch)
        );
        CREATE INDEX IF NOT EXISTS by_age ON batches (received);
    """)
    return db


class PeerBudget:
    def __init__(self):
        self.tokens = REQUEST_BURST
        self.updated = time.monotonic()
        self.sessions = deque()

    def allow_request(self):
        now = time.monotonic()
        refill = (now - self.updated) * REQUESTS_PER_MINUTE / 60
        self.tokens = min(REQUEST_BURST, self.tokens + refill)
        self.updated = now
        if self.tokens < 1:
            return False
        self.tokens -= 1
        return True

    def allow_session(self):
        now = time.monotonic()
        while self.sessions and self.sessions[0] <= now - 60:
            self.sessions.popleft()
        if len(self.sessions) >= SESSIONS_PER_MINUTE:
            return False
        self.sessions.append(now)
        return True


def store(db, batch, peer):
    key = batch["session"], batch["batch"]
    data = json.dumps(batch, separators=(",", ":"), sort_keys=True).encode()
    with db:
        db.execute("BEGIN IMMEDIATE")
        old = db.execute("SELECT payload FROM batches WHERE session=? AND batch=?", key).fetchone()
        if old:
            return 204 if old[0] == data else 409
        used = db.execute("SELECT SUM(length(payload)) FROM batches WHERE session=?", key[:1]).fetchone()[0]
        if (used or 0) + len(data) > SESSION_LIMIT:
            return 429
        if used is None and not peer.allow_session():
            return 429
        db.execute("INSERT INTO batches VALUES (?,?,?,?)", (*key, now_ms(), data))
    return 204


class Handler(BaseHTTPRequestHandler):
    timeout = 5

    def log_message(self, *args):
        pass

    def reply(self, status):
        self.send_response_only(status)
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

    def send_error(self, code, *args, **kwargs):
        self.reply(405 if code == 501 else code)

    def do_POST(self):
        if self.path != "/tapo/v1":
            return self.reply(404)
        peer = self.server.peer_budget(self.headers.get("X-Tapo-Peer", ""))
        if not peer.allow_request():
            return self.reply(429)
        if "Transfer-Encoding" in self.headers or len(self.headers.get_all("Content-Length", [])) > 1:
            return self.reply(400)
        length = self.headers.get("Content-Length")
        if length is None:
            return self.reply(411)
        if not re.fullmatch(r"[0-9]+", length):
            return self.reply(400)
        if len(length) > 5 or int(length) > BODY_LIMIT:
            return self.reply(413)
        if self.headers.get_content_type() != "application/json" or "Content-Encoding" in self.headers:
            return self.reply(415)
        try:
            raw = self.rfile.read(int(length))
            if len(raw) != int(length):
                return self.reply(400)
            batch = validate(raw, self.server.names, self.server.fields)
        except (ValueError, RecursionError):
            return self.reply(400)
        try:
            result = store(self.server.db, batch, peer)
        except sqlite3.Error as error:
            result = 507 if "full" in str(error).lower() else 503
        self.reply(result)


class Collector(HTTPServer):
    request_queue_size = 64

    def __init__(self, path, schema, port):
        self.names = set(schema["events"])
        self.fields = set(schema["fields"])
        self.peers = OrderedDict()
        super().__init__(("127.0.0.1", port), Handler)
        self.db = database(path)
        self.next_cleanup = 0
        self.service_actions()

    def peer_budget(self, host):
        # Caddy overwrites this header. Keep only a process-local hash in the LRU.
        try:
            key = hash(ip_address(host).packed)
        except ValueError:
            key = None
        if key in self.peers:
            self.peers.move_to_end(key)
        else:
            if len(self.peers) >= MAX_PEERS:
                self.peers.popitem(last=False)
            self.peers[key] = PeerBudget()
        return self.peers[key]

    def service_actions(self):
        if time.monotonic() >= self.next_cleanup:
            cutoff = now_ms() - RETENTION_MS
            # Keep the rollback journal bounded even after a long downtime.
            while True:
                with self.db:
                    deleted = self.db.execute("""
                        DELETE FROM batches WHERE rowid IN
                            (SELECT rowid FROM batches WHERE received < ? LIMIT 128)
                    """, (cutoff,)).rowcount
                if deleted < 128:
                    break
            self.next_cleanup = time.monotonic() + 3600

    def server_close(self):
        if hasattr(self, "db"):
            self.db.close()
        super().server_close()


def inspect(db, prefix):
    cutoff = now_ms() - RETENTION_MS
    if prefix is None:
        for session, received, count, size in db.execute("""
            SELECT session, MAX(received), COUNT(*), SUM(length(payload)) FROM batches
            WHERE received >= ? GROUP BY session ORDER BY MAX(received) DESC
        """, (cutoff,)):
            print(json.dumps(dict(session=session, lastReceived=received, batches=count, bytes=size)))
        return
    if not re.fullmatch(r"[0-9a-f]{8}[0-9a-f-]{0,28}", prefix, re.I):
        raise SystemExit("Supply at least the first 8 characters of a session UUID.")
    matches = db.execute("""
        SELECT DISTINCT session FROM batches WHERE session GLOB ? AND received >= ? LIMIT 2
    """, (prefix.lower() + "*", cutoff)).fetchall()
    if len(matches) != 1:
        raise SystemExit("Session not found." if not matches else "Ambiguous prefix. Supply more characters.")
    for received, payload in db.execute("""
        SELECT received, payload FROM batches WHERE session=? AND received >= ? ORDER BY batch
    """, (matches[0][0], cutoff)):
        print(json.dumps(dict(received=received, **json.loads(payload)), separators=(",", ":")))


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("serve")
    commands.add_parser("list")
    commands.add_parser("read").add_argument("prefix")
    args = parser.parse_args()
    path = Path(os.getenv("TAPO_DIAGNOSTICS_DIR", "/var/lib/tapo-diagnostics")).resolve() / "batches.sqlite3"
    if args.command == "serve":
        default = Path(__file__).with_name("diagnostic-schema.json")
        if not default.exists():
            default = default.parent / "../../src/shared/diagnostic-schema.json"
        schema = json.loads(Path(os.getenv("TAPO_DIAGNOSTICS_SCHEMA", default)).read_text())
        port = int(os.getenv("TAPO_DIAGNOSTICS_PORT", "8787"))
        with Collector(path, schema, port) as server:
            server.serve_forever()
    else:
        db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
        try:
            inspect(db, getattr(args, "prefix", None))
        finally:
            db.close()


if __name__ == "__main__":
    main()
