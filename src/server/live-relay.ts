import type tls from "node:tls";
import { DEVICE_ERROR_KEYS, tServer } from "../shared/i18n";
import type { ResolvedLanguage } from "../shared/types";
import { createRelayPartDemuxer, TapoCloudError, writeRelaySequenceAck } from "./tapo-cloud";

// Spread out grid starts without waiting for a silent camera's full video timeout.
const MAX_START_HOLD_MS = 3000;

export class LiveRelayStarts {
  private available = 4;
  private waiting = new Set<() => void>();

  get depth(): number {
    return this.waiting.size;
  }

  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (this.available > 0) {
      this.available--;
    } else {
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          this.waiting.delete(start);
          signal.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          this.waiting.delete(start);
          reject(signal.reason);
        };
        this.waiting.add(start);
        signal.addEventListener("abort", cancel, { once: true });
      });
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", release);
      const next = this.waiting.values().next().value;
      if (next) next();
      else this.available++;
    };
    // Let a slow startup continue in parallel. Its eventual result cannot release twice.
    const timer = setTimeout(release, MAX_START_HOLD_MS);
    signal.addEventListener("abort", release, { once: true });
    return release;
  }
}

export function relayRetryDelayMs(failures: number): number {
  const maxMs = Math.min(60_000, 2500 * 2 ** (failures - 1));
  return Math.round(maxMs * (0.8 + Math.random() * 0.2));
}

export type RelayDiagnosis = (deviceId: string, event: string, fields: Record<string, number>) => void;

// Stable diagnostic codes. Never serialize error text, host names or protocol metadata.
export enum RelayEnd {
  Intended = 0, Remote = 1, Cloud = 2, Http = 3, Control = 4, SocketTimeout = 5,
  VideoTimeout = 6, Transport = 7, Encrypted = 8, NoCredentials = 9, AllocationTimeout = 10, Unexpected = 11,
}

function failureCode(error: unknown): number {
  if (error instanceof TapoCloudError) {
    const code = error.code ?? 0;
    return Number.isInteger(code) && Math.abs(code) <= 999999 ? code : 0;
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  switch (code) {
    case "ENOTFOUND": case "EAI_AGAIN": return 1;
    case "ECONNREFUSED": return 2;
    case "ECONNRESET": return 3;
    case "ETIMEDOUT": return 4;
    case "ENETUNREACH": case "EHOSTUNREACH": return 5;
    case "EPIPE": return 6;
    default: return 0;
  }
}

export class LiveRelayTrace {
  private readonly queuedAt = Date.now();
  private sampleAt = this.queuedAt;
  private sampleBytes = 0;
  private timer?: ReturnType<typeof setInterval>;
  private ended = false;
  private bytes = 0;
  private parts = 0;
  private controls = 0;
  private acks = 0;
  private gaps = 0;
  private unacked = 0;
  private sequence?: number;
  private lastVideoAt?: number;
  private keyframe = false;
  httpStatus = 0;

  constructor(
    private diagnose: RelayDiagnosis,
    private deviceId: string,
    private attempt: number,
    private listeners: () => { subscribers: number; audioSubscribers: number },
  ) {}

  emit(event: string, fields: Record<string, number> = {}): void {
    try {
      const data: Record<string, number> = {
        attempt: this.attempt, ms: Math.max(0, Date.now() - this.queuedAt), ...fields,
      };
      for (const key of Object.keys(data)) {
        if (!Number.isSafeInteger(data[key])) delete data[key];
      }
      this.diagnose(this.deviceId, event, data);
    } catch {
      // Recording diagnostics must never interrupt a feed.
    }
  }

  start(hd: boolean): void {
    this.emit("relay_start", { waitMs: Math.max(0, Date.now() - this.queuedAt), hd: Number(hd), ...this.listeners() });
  }

  allocation(started: number, status: number, error?: unknown): void {
    this.emit("relay_alloc", { ms: Math.max(0, Date.now() - started), status, code: failureCode(error) });
  }

  observe(socket: tls.TLSSocket): void {
    socket.once("connect", () => this.emit("relay_tcp"));
    socket.once("secureConnect", () => this.emit("relay_tls"));
    socket.once("data", () => this.emit("relay_first_byte"));
    this.sampleAt = Date.now();
    this.timer = setInterval(() => this.emit("relay_stats", this.stats()), 10_000);
  }

  http(status: number): void {
    this.httpStatus = status;
    this.emit("relay_http", { status });
  }

  part(control: boolean, sequence: number, ack: boolean): void {
    if (++this.parts === 1) this.emit("relay_first_part", { controls: Number(control) });
    if (control) this.controls++;
    if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > 0xffffffff) return;
    if (this.sequence !== undefined && sequence > this.sequence + 1) {
      this.gaps = Math.min(0xffffffff, this.gaps + sequence - this.sequence - 1);
    }
    this.sequence = sequence;
    if (ack) this.acks++;
    this.unacked = ack ? 0 : this.unacked + 1;
  }

  media(bytes: number, video: boolean, keyframe: boolean, now: number): void {
    this.bytes += bytes;
    if (video) {
      if (this.lastVideoAt === undefined) this.emit("relay_video");
      this.lastVideoAt = now;
    }
    if (!this.keyframe && keyframe) {
      this.keyframe = true;
      this.emit("relay_keyframe");
    }
  }

  private stats() {
    const now = Date.now();
    const kbps = Math.round(((this.bytes - this.sampleBytes) * 8) / Math.max(1, now - this.sampleAt));
    this.sampleBytes = this.bytes;
    this.sampleAt = now;
    return {
      bytes: this.bytes, parts: this.parts, controls: this.controls, acks: this.acks,
      gaps: this.gaps, unacked: this.unacked, kbps, ...this.listeners(),
      videoAgeMs: this.lastVideoAt === undefined ? -1 : Math.max(0, now - this.lastVideoAt),
    };
  }

  end(reason: RelayEnd, error?: unknown): void {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.timer);
    this.emit("relay_end", {
      reason, intended: Number(reason === RelayEnd.Intended), status: this.httpStatus,
      code: failureCode(error), ...this.stats(),
    });
  }
}

export function createLiveRelayDemuxer(
  socket: tls.TLSSocket,
  onMedia: (payload: Buffer) => void,
  getLang: () => ResolvedLanguage,
  trace?: LiveRelayTrace,
) {
  let sessionId: string | undefined;
  let lastAck = -1;
  return createRelayPartDemuxer((headers, payload) => {
    sessionId ??= headers["x-session-id"];
    const sequence = Number(headers["x-data-sequence"]);
    const ack = Number.isFinite(sequence) && sequence - lastAck >= 10;
    if (ack) {
      writeRelaySequenceAck(socket, sequence, sessionId);
      lastAck = sequence;
    }

    const control = headers["content-type"]?.toLowerCase().includes("application/json") ?? false;
    trace?.part(control, sequence, ack);
    if (!control) {
      onMedia(payload);
      return;
    }

    let message;
    try {
      message = JSON.parse(payload.toString("utf8"));
    } catch {
      return;
    }
    const { result, params } = message ?? {};
    const id = result?.session_id ?? params?.session_id;
    if (id != null) sessionId ??= String(id);
    const code = Number(result?.error_code ?? params?.error_code ?? message?.error_code ?? 0);
    if (Number.isFinite(code) && code !== 0) {
      throw new TapoCloudError(
        tServer(getLang(), DEVICE_ERROR_KEYS[code] ?? "camera_rejected_request", { code }),
        code,
      );
    }
    if (params?.event_type === "stream_status" && ["finished", "end", "stopped"].includes(params.status)) {
      throw new TapoCloudError(tServer(getLang(), "stream_closed"));
    }
  }, getLang, trace ? (status) => trace.http(status) : undefined);
}
