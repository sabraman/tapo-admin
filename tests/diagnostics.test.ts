import { expect, spyOn, test } from "bun:test";
import { StreamDiagnostics } from "../src/server/diagnostics";
import type { CameraTelemetry, DashboardSettings } from "../src/shared/types";
import schema from "../src/shared/diagnostic-schema.json" with { type: "json" };

const settings: DashboardSettings = {
  gridResolution: "VGA", gridFps: 0.5, gridTransport: "webcodecs", autoCycleSeconds: 0, language: "ru",
};

function snapshot() {
  const c: CameraTelemetry = {
    deviceId: "private-id", status: "error", mode: "grid_low", resolution: "VGA", gridFps: 0.5,
    subscribers: 1, audioSubscribers: 0, kbps: 0, bytesTotal: 42, connectLatencyMs: null,
    lastFrameAt: null, reconnects: 17, lastError: "private-name HTTP/1.1 500 Internal Server Error private-token",
  };
  return { cameras: { [c.deviceId]: c }, settings, ffmpeg: true, version: "0.2.5" };
}

test("opt-in snapshots existing workers, with an allowlist and per-session camera numbers", async () => {
  const bodies: string[] = [];
  const d = new StreamDiagnostics(snapshot, async body => { bodies.push(body); return true; });
  try {
    d.record("private-id", "relay_start", { ms: 1 });
    await d.flush();
    expect(bodies).toBeEmpty();
    d.start();
    const id = d.status().id;
    d.start();
    expect(d.status().id).toBe(id);
    d.record("private-id", "relay_http", { status: 500, code: NaN, alias: "private-alias", unknown: 123 });
    d.record("private-id", "private-message", { ms: 5 });
    d.client([{ deviceId: "private-id", event: "client_error", reason: 6, camera: 42, ts: 0, code: "private-code" }]);
    await d.flush();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toMatch(/private|unknown|deviceId|relay_start/);
    const { session, events } = JSON.parse(bodies[0]!);
    expect(session.slice(0, 8)).toBe(id);
    expect(events).toHaveLength(5);
    expect(events[0]).toMatchObject({ event: "session_start", camera: 0, gridFpsX10: 5, version: 205 });
    expect(events[1]).toMatchObject({ event: "camera_state", camera: 1, reconnects: 17, code: 500 });
    expect(events[2]).toMatchObject({ event: "runtime", active: 1, failed: 1 });
    expect(events[3].code).toBeUndefined();
    expect(events[4]).toMatchObject({ camera: 1, event: "client_error", reason: 6 });
    expect(events[4].code).toBeUndefined();
    expect(events[4].ts).toBeGreaterThan(0);
    d.stop();
    d.start();
    expect(d.status().id).not.toBe(id);
    expect(d.export()).not.toContain("client_error");
  } finally { d.clear(); }
});

test("a lost response retries the exact same batch before new events", async () => {
  const bodies: string[] = [];
  const d = new StreamDiagnostics(snapshot, async body => { bodies.push(body); return bodies.length > 1; });
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    d.start();
    await d.flush();
    expect(d.status()).toMatchObject({ failed: true, sent: 0, pending: 3 });
    d.record("private-id", "relay_retry", { retryMs: 3000 });
    await d.flush();
    expect(bodies).toHaveLength(1);
    clock.mockReturnValue(now + 2100);
    await d.flush();
    expect(bodies[1]).toBe(bodies[0]);
    expect(d.status()).toMatchObject({ failed: false, sent: 3, pending: 1 });
    await d.flush();
    expect(JSON.parse(bodies[2]!)).toMatchObject({ batch: 1, events: [{ event: "relay_retry" }] });
    expect(d.status().pending).toBe(0);
  } finally {
    clock.mockRestore();
    d.clear();
  }
});

test("stop aborts an in-flight batch and a late response cannot change a new session", async () => {
  const pending = Promise.withResolvers<boolean>();
  let upload: AbortSignal | undefined;
  const d = new StreamDiagnostics(snapshot, (_, signal) => {
    upload = signal;
    return pending.promise;
  });
  try {
    d.start();
    const sent = d.flush();
    d.stop();
    expect(upload?.aborted).toBe(true);
    d.start();
    pending.resolve(true);
    await sent;
    expect(d.status()).toMatchObject({ active: true, sent: 0, pending: 3 });
  } finally { d.clear(); }
});

test("expiry prevents further collection and sends, preserving the local export", async () => {
  let count = 0;
  const d = new StreamDiagnostics(snapshot, async () => { count++; return true; }, 25);
  try {
    d.start();
    await Bun.sleep(50);
    expect(d.active).toBe(false);
    d.record("private-id", "relay_start", {});
    await d.flush();
    expect(count).toBe(0);
    expect(d.export()).toContain("session_start");
    expect(d.export()).not.toContain("relay_start");
  } finally { d.clear(); }
});

test("large grids stay within both collector batch limits", async () => {
  const bodies: string[] = [];
  const d = new StreamDiagnostics(snapshot, async body => { bodies.push(body); return true; });
  try {
    d.start();
    const values = Object.fromEntries(schema.fields.map(k => [k, Number.MAX_SAFE_INTEGER]));
    for (let i = 0; i < 300; i++) d.record("private-id", "relay_stats", values);
    for (let i = 0; i < 10 && d.status().pending; i++) await d.flush();
    expect(d.status().sent).toBe(303);
    for (const body of bodies) {
      expect(JSON.parse(body).events.length).toBeLessThanOrEqual(128);
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(96 * 1024);
    }
  } finally { d.clear(); }
});
