# Tapo Admin diagnostics

The Python 3 collector accepts JSON batches on `POST /tapo/v1`. Operators read the SQLite database locally. The HTTP service has no read or list endpoint.

## Deploy

Run these commands as an administrator from the repository root on a systemd host. The scripts use only the Python standard library.

```sh
install -d -m 0755 /opt/tapo-diagnostics
install -m 0644 deploy/diagnostics/collector.py deploy/diagnostics/summarize.py \
  src/shared/diagnostic-schema.json /opt/tapo-diagnostics/
install -m 0644 deploy/diagnostics/tapo-diagnostics.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now tapo-diagnostics
```

Use the site block in [Caddyfile.example](Caddyfile.example) with the upload hostname. Validate the merged Caddy configuration before reloading. Keep the collector on loopback. Caddy terminates HTTPS, overwrites `X-Tapo-Peer` with the remote address and removes cookies and authorization. Keep access logging disabled for this route. Update the schema alongside the app and restart the collector to load changes.

The service uses a dynamic account. Its defaults are port `8787`, directory `/var/lib/tapo-diagnostics` and schema `/opt/tapo-diagnostics/diagnostic-schema.json`. Override them with `TAPO_DIAGNOSTICS_PORT`, `TAPO_DIAGNOSTICS_DIR` and `TAPO_DIAGNOSTICS_SCHEMA`. If you change the data directory, grant the service write access there and use the same directory for the CLI.

## Inspect a session

Run the CLI locally with permission to read the private state directory. Substitute the first eight characters of the session UUID. Extend the prefix if it matches multiple sessions.

```sh
cd /opt/tapo-diagnostics
python3 collector.py list
python3 collector.py read 1234abcd | python3 summarize.py
```

`read` emits one JSON line per batch, ordered by batch number. Use the raw rows to correlate a specific camera and relay attempt. The summary combines observations across attempts, grouped by camera and client transport. It omits detail for cameras with only inactive samples. Timings use `count@maximum` in milliseconds. Codes use `value(count)`. Batch gaps indicate missing numbers between received batches. A missing event can also mean that recording began after the stream started or that the app lost a report.

| Signal | Interpretation |
| --- | --- |
| Runtime | Camera 0 holds session metadata and runtime samples. CPU usage of 100% corresponds to one core. |
| Relay | `cloudHTTP` covers allocation. `relayHTTP` covers the stream response. A status of 0 means no response status was recorded. Retries count scheduled retries. Reconnects show the largest sampled worker counter. |
| Stages | Queue wait and allocation are individual durations. TCP, TLS, first byte, multipart data, video and keyframe timings start at queue entry. A control message can precede video. |
| FFmpeg | First output is timed from process launch. JPEG and fMP4 use separate processes. WebCodecs can play without either one. |
| Client | First bytes, decoder readiness and first frame are timed from attachment or reset. Client reports with no first frame narrow down blank tiles. Check reported errors, fallback transport and stalls. Native HTTP MJPEG may report only the initial image load. |

## Privacy and limits

The app sends a random session UUID, session-local camera numbers, timestamps, allowlisted event names and integer fields. The collector rejects extra fields and free text. Treat submissions as untrusted. The endpoint accepts public writes. The collector stores no source addresses. Its in-memory limiter tracks up to 4,096 hashed peers and allows 100 requests per minute with a burst of 30 and ten new sessions per rolling minute.

Each request accepts 1–128 events and up to 96 KiB. Successful writes and identical retries return 204. Conflicting retries return 409. Oversized bodies return 413. Rate limits and the 30 MiB per-session payload cap return 429. The SQLite database cap is 512 MiB and a full database returns 507. Reads exclude records older than seven days by server receipt time. Cleanup runs at startup and hourly.

Run `python3 -B -m unittest discover -s deploy/diagnostics` from the repository root to exercise the collector and summary.
