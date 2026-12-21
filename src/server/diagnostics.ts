import { availableParallelism, totalmem } from "node:os";
import schema from "../shared/diagnostic-schema.json" with { type: "json" };
import type { CameraTelemetry, DashboardSettings, DiagnosticStatus, RelayStatus } from "../shared/types";

const ENDPOINT = "https://tapo.77-105-160-86.sslip.io/tapo/v1";
const SESSION_MS = 15 * 60_000;
const SNAPSHOT_MS = 10_000;
// Bound memory even offline, leaving room for batch envelopes under the collector quota.
const MAX_BYTES = 24 * 1024 * 1024;
const MAX_EVENTS = 120_000;
const eventNames = new Set(schema.events);
const fields = new Set(schema.fields);
const statusCode: Record<RelayStatus, number> = {
  idle: 0, connecting: 1, streaming: 2, reconnecting: 3, offline: 4, encrypted: 5, error: 6,
};

interface Snapshot {
  cameras: Record<string, CameraTelemetry>;
  settings: DashboardSettings;
  ffmpeg: boolean;
  version: string;
}

async function upload(body: string, signal: AbortSignal) {
  const response = await fetch(ENDPOINT, {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
    signal, redirect: "error", credentials: "omit", referrerPolicy: "no-referrer",
  });
  await response.body?.cancel();
  return response.status === 204;
}

export class StreamDiagnostics {
  private id: string | null = null;
  private endsAt = 0;
  private numbers = new Map<string, number>();
  private lines: string[] = [];
  private bytes = 0;
  private sent = 0;
  private dropped = 0;
  private batch = 0;
  private failures = 0;
  private nextSend = 0;
  private retry?: { body: string; count: number };
  private sending?: AbortController;
  private expire?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setInterval>;
  private sampledAt = 0;
  private cpu = { user: 0, system: 0 };

  constructor(
    private snapshot: () => Snapshot,
    private send = upload,
    private duration = SESSION_MS,
  ) {}

  get active() {
    return this.timer !== undefined && Date.now() < this.endsAt;
  }

  status(): DiagnosticStatus {
    return {
      active: this.active, id: this.id?.slice(0, 8) ?? null, endsAt: this.endsAt,
      sent: this.sent, pending: this.lines.length - this.sent, dropped: this.dropped,
      failed: this.failures > 0, cameraNumbers: Object.fromEntries(this.numbers),
    };
  }

  start() {
    if (this.active) return;
    this.clear();
    this.id = crypto.randomUUID();
    this.endsAt = Date.now() + this.duration;
    this.expire = setTimeout(() => this.stop(), this.duration);
    this.timer = setInterval(() => {
      if (!this.active) return this.stop();
      if (Date.now() - this.sampledAt >= SNAPSHOT_MS) this.sample();
      void this.flush();
    }, 2_000);
    this.sample(true);
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.expire);
    this.timer = this.expire = undefined;
    this.sending?.abort();
    this.sending = this.retry = undefined;
    this.endsAt = Math.min(this.endsAt, Date.now());
  }

  clear() {
    this.stop();
    this.id = null;
    this.numbers.clear();
    this.lines = [];
    this.bytes = this.sent = this.dropped = this.batch = this.failures = this.nextSend = this.endsAt = 0;
  }

  export() {
    return this.lines.join("\n") + "\n";
  }

  record(deviceId: string | null, event: string, values: Record<string, unknown>) {
    if (!this.active || !eventNames.has(event)) return;
    const camera = deviceId === null ? 0 : this.numbers.get(deviceId);
    if (camera === undefined) return;
    // Build a fresh object. Neither the local identifier nor free-form strings can cross this boundary.
    const safe: Record<string, number | string> = { event, camera, ts: Date.now() };
    for (const [key, value] of Object.entries(values)) {
      if (fields.has(key) && typeof value === "number" && Number.isSafeInteger(value)) safe[key] = value;
    }
    const line = JSON.stringify(safe);
    if (this.lines.length >= MAX_EVENTS || this.bytes + line.length > MAX_BYTES) {
      this.dropped++;
      return;
    }
    this.lines.push(line);
    this.bytes += line.length;
  }

  client(events: unknown[]) {
    for (const item of events) {
      if (!item || typeof item !== "object") continue;
      const data = item as Record<string, unknown>;
      if (typeof data.deviceId === "string" && typeof data.event === "string" && data.event.startsWith("client_")) {
        this.record(data.deviceId, data.event, data);
      }
    }
  }

  private sample(initial = false) {
    const { cameras, settings, ffmpeg, version } = this.snapshot();
    const now = Date.now();
    const cpu = process.cpuUsage();
    const memory = process.memoryUsage();
    const elapsed = now - this.sampledAt;
    const used = cpu.user - this.cpu.user + cpu.system - this.cpu.system;
    this.cpu = cpu;
    this.sampledAt = now;
    const items = Object.values(cameras);
    const grid = {
      cameraCount: items.length, ffmpeg: Number(ffmpeg), gridFpsX10: settings.gridFps * 10,
      transport: settings.gridTransport === "webcodecs" ? 1 : 2, hd: Number(settings.gridResolution === "HD"),
    };
    if (initial) {
      const [major, minor, patch] = version.split(".").map(Number);
      this.record(null, "session_start", {
        ...grid, version: major * 10000 + minor * 100 + patch,
        os: process.platform === "darwin" ? 1 : process.platform === "win32" ? 2 : process.platform === "linux" ? 3 : 0,
        arch: process.arch === "arm64" ? 1 : process.arch === "x64" ? 2 : 0,
        cores: availableParallelism(), memoryMB: Math.round(totalmem() / 1048576),
      });
    }
    let active = 0, streaming = 0, waiting = 0, failed = 0;
    for (const c of items) {
      if (!this.numbers.has(c.deviceId)) this.numbers.set(c.deviceId, this.numbers.size + 1);
      if (c.subscribers || c.audioSubscribers) {
        active++;
        if (c.status === "streaming") streaming++;
        else if (c.status === "connecting" || c.status === "reconnecting") waiting++;
        else failed++;
      } else if (!initial) continue;
      this.record(c.deviceId, "camera_state", {
        status: statusCode[c.status], hd: Number(c.resolution === "HD"),
        subscribers: c.subscribers, audioSubscribers: c.audioSubscribers, bytes: c.bytesTotal,
        kbps: Math.round(c.kbps), latencyMs: c.connectLatencyMs ?? -1, reconnects: c.reconnects,
        videoAgeMs: c.lastFrameAt === null ? -1 : Math.max(0, now - c.lastFrameAt),
        code: Number(c.lastError?.match(/HTTP\/\d(?:\.\d)?\s+([1-5]\d\d)\b/i)?.[1] ?? 0),
      });
    }
    this.record(null, "runtime", {
      ...grid, active, streaming, waiting, failed, rssMB: Math.round(memory.rss / 1048576),
      heapMB: Math.round(memory.heapUsed / 1048576),
      ...(initial ? {} : { cpuPct: Math.round(used / (10 * elapsed)), lagMs: elapsed - SNAPSHOT_MS }),
    });
  }

  private nextBatch() {
    let count = 0, size = 0;
    for (const line of this.lines.slice(this.sent, this.sent + 128)) {
      if (size + line.length > 95 * 1024) break;
      size += line.length + 1;
      count++;
    }
    const events = this.lines.slice(this.sent, this.sent + count).join(",");
    return { body: `{"session":"${this.id}","batch":${this.batch},"events":[${events}]}`, count };
  }

  async flush() {
    if (!this.active || this.sending || this.sent === this.lines.length || Date.now() < this.nextSend) return;
    // Retry an identical batch even if more events arrived after a lost response.
    const batch = this.retry ??= this.nextBatch();
    const controller = this.sending = new AbortController();
    try {
      const ok = await this.send(batch.body, AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]));
      if (controller.signal.aborted) return;
      if (!ok) throw new Error("Upload failed");
      this.sent += batch.count;
      this.batch++;
      this.retry = undefined;
      this.failures = this.nextSend = 0;
    } catch {
      if (!controller.signal.aborted) {
        this.failures++;
        this.nextSend = Date.now() + Math.min(30_000, 1000 * 2 ** this.failures);
      }
    } finally {
      if (this.sending === controller) this.sending = undefined;
    }
  }
}
