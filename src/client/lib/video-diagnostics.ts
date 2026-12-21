// These codes cross the diagnostics API. Never serialize exceptions, media or socket URLs.
export const VideoIssue = {
  socket: 1, missingTrack: 2, missingConfig: 3, unsupported: 4, reader: 5, decode: 6,
  draw: 7, stalled: 8, jpeg: 9, mseSetup: 10, mseAppend: 11, playback: 12,
  httpFallback: 13, webCodecsUnavailable: 14,
} as const;

export type VideoIssue = (typeof VideoIssue)[keyof typeof VideoIssue];
type EventName =
  | "client_attached" | "client_ws_open" | "client_first_bytes" | "client_decoder_ready"
  | "client_first_frame" | "client_metrics" | "client_stall" | "client_reset"
  | "client_ws_close" | "client_error" | "client_fallback";

const streams = new Set<VideoDiagnostics>();
const pending: { deviceId: string; event: EventName; transport: number; quality: number; elapsedMs: number }[] = [];
let timer: ReturnType<typeof setInterval> | undefined;
let sending: AbortController | undefined;

async function tick() {
  const now = performance.now();
  for (const stream of streams) stream.sample(now);
  if (!timer || sending || !pending.length) return;
  const controller = new AbortController();
  sending = controller;
  try {
    await fetch("/api/diagnostics/events", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Tapo-Diagnostics": "1" },
      body: JSON.stringify({ events: pending.splice(0, 48) }),
      signal: controller.signal,
      redirect: "error",
      referrerPolicy: "same-origin",
    });
  } catch {
    // Drop a lost batch. Diagnostics must never delay playback or trigger retries.
  } finally {
    if (sending === controller) sending = undefined;
  }
}

export function setVideoDiagnosticsEnabled(enabled: boolean): void {
  if (enabled === Boolean(timer)) return;
  if (enabled) {
    timer = setInterval(tick, 1000);
    for (const stream of streams) stream.start();
  } else {
    clearInterval(timer);
    timer = undefined;
    sending?.abort();
    sending = undefined;
    pending.length = 0;
    for (const stream of streams) stream.pause();
  }
}

const counters = () => ({ bytes: 0, frames: 0, dropped: 0, queue: 0 });

export class VideoDiagnostics {
  private active = false;
  private started = 0;
  private sampled = 0;
  private firstBytes = false;
  private firstFrame = false;
  private lastFrame: number | null = null;
  private stalled = false;
  private width = 0;
  private height = 0;
  private counts = counters();
  private lastError?: VideoIssue;
  private stopWatching?: () => void;
  private playbackDrops = 0;
  private nativeImage = false;

  constructor(
    private deviceId: string,
    private transport: 1 | 2 | 3,
    private quality: "grid" | "hd",
    private options: { video?: HTMLVideoElement; unavailable?: boolean } = {},
  ) {
    streams.add(this);
    if (timer) this.start();
  }

  start() {
    this.active = true;
    this.restart();
    this.emit("client_attached");
    if (this.options.unavailable) this.fallback(VideoIssue.webCodecsUnavailable);
    if (this.nativeImage) this.fallback(VideoIssue.httpFallback);
    if (this.options.video) this.watchPlayback(this.options.video);
  }

  pause() {
    this.active = false;
    this.stopWatching?.();
    this.stopWatching = undefined;
  }

  dispose() {
    this.pause();
    streams.delete(this);
  }

  private restart() {
    this.started = this.sampled = performance.now();
    this.firstFrame = this.firstBytes = this.stalled = false;
    this.lastFrame = null;
    this.width = this.height = 0;
    this.counts = counters();
    this.lastError = undefined;
  }

  private emit(event: EventName, values?: Record<string, number>) {
    if (!this.active || pending.length >= 384) return;
    pending.push({
      deviceId: this.deviceId, event, transport: this.transport, quality: this.quality === "grid" ? 1 : 2,
      elapsedMs: Math.round(performance.now() - this.started), ...values,
    });
  }

  open() {
    this.emit("client_ws_open");
  }

  reset(code?: number) {
    this.nativeImage = false;
    if (!this.active) return;
    if (code === undefined) this.emit("client_reset");
    else this.emit("client_ws_close", { code });
    this.stopWatching?.();
    this.stopWatching = undefined;
    this.restart();
  }

  data(bytes: number, queue = 0) {
    if (!this.active) return;
    this.counts.bytes += bytes;
    this.counts.queue = Math.max(this.counts.queue, queue);
    if (this.firstBytes) return;
    this.firstBytes = true;
    this.lastFrame ??= performance.now();
    this.emit("client_first_bytes", { bytes });
  }

  configured(width = 0, height = 0) {
    if (!this.active) return;
    if (this.options.video && !this.stopWatching) this.watchPlayback(this.options.video);
    this.emit("client_decoder_ready", { width, height });
  }

  frame(width: number, height: number, count = 1) {
    if (!this.active) return;
    if (!this.firstFrame) {
      this.firstFrame = true;
      this.emit("client_first_frame", { width, height });
    }
    // A native multipart <img> may signal only its first load. It exposes no byte or frame counts.
    if (this.nativeImage) return;
    this.lastFrame = performance.now();
    this.stalled = false;
    this.width = width;
    this.height = height;
    this.counts.frames += count;
  }

  drop(count = 1) {
    if (this.active) this.counts.dropped += count;
  }

  error(reason: VideoIssue) {
    if (!this.active || this.lastError === reason) return;
    this.lastError = reason;
    this.emit("client_error", { reason });
  }

  fallback(reason: VideoIssue) {
    if (reason === VideoIssue.httpFallback) this.nativeImage = true;
    this.emit("client_fallback", { reason });
  }

  sample(now: number) {
    if (!this.active) return;
    const intervalMs = Math.round(now - this.sampled);
    if (!this.stalled && this.lastFrame !== null && now - this.lastFrame >= 10_000) {
      this.stalled = true;
      this.emit("client_stall", { stallMs: Math.round(now - this.lastFrame), ...this.counts });
    }
    if (intervalMs < 10_000) return;
    if (this.stopWatching && this.options.video) {
      const dropped = this.options.video.getVideoPlaybackQuality?.().droppedVideoFrames ?? 0;
      this.drop(Math.max(0, dropped - this.playbackDrops));
      this.playbackDrops = dropped;
    }
    if (this.counts.bytes || this.counts.frames) {
      this.emit("client_metrics", {
        ...this.counts, intervalMs, fps: Math.round(this.counts.frames * 1000 / intervalMs),
        width: this.width, height: this.height,
      });
    }
    this.sampled = now;
    this.counts = counters();
    this.lastError = undefined;
  }

  private watchPlayback(video: HTMLVideoElement) {
    // Count frames presented by the browser, not fragments queued for the media source.
    this.playbackDrops = video.getVideoPlaybackQuality?.().droppedVideoFrames ?? 0;
    let previous = 0;
    if (typeof video.requestVideoFrameCallback === "function") {
      const rendered: VideoFrameRequestCallback = (_, frame) => {
        if (!this.active) return;
        const count = previous ? Math.max(1, frame.presentedFrames - previous) : 1;
        previous = frame.presentedFrames;
        this.frame(frame.width, frame.height, count);
        id = video.requestVideoFrameCallback(rendered);
      };
      let id = video.requestVideoFrameCallback(rendered);
      this.stopWatching = () => video.cancelVideoFrameCallback(id);
    } else {
      const update = () => {
        if (video.readyState < 2 || video.paused) return;
        const quality = video.getVideoPlaybackQuality?.();
        const total = quality ? quality.totalVideoFrames - quality.droppedVideoFrames : 1;
        if (total && total !== previous) {
          this.frame(video.videoWidth, video.videoHeight, previous ? Math.max(1, total - previous) : 1);
        }
        previous = total;
      };
      video.addEventListener("timeupdate", update);
      this.stopWatching = () => video.removeEventListener("timeupdate", update);
    }
  }
}
