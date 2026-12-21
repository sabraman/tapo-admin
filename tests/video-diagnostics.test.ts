import { expect, mock, spyOn, test } from "bun:test";
import { attachMjpegStream } from "../src/client/lib/mjpeg";
import {
  setVideoDiagnosticsEnabled,
  VideoDiagnostics,
  VideoIssue,
} from "../src/client/lib/video-diagnostics";

function capture() {
  const clock = spyOn(performance, "now").mockReturnValue(0);
  const timers = spyOn(globalThis, "setInterval");
  const post = spyOn(globalThis, "fetch").mockImplementation((async (_url) => new Response(null)) as typeof fetch);
  return {
    post,
    timers,
    at(ms: number) {
      clock.mockReturnValue(ms);
    },
    async tick(ms: number) {
      clock.mockReturnValue(ms);
      const flush = timers.mock.calls.at(-1)?.[0] as () => Promise<void>;
      await flush();
    },
    events() {
      return post.mock.calls.flatMap(([, init]) => JSON.parse(String(init?.body)).events as { event: string; [key: string]: string | number }[]);
    },
    [Symbol.dispose]() {
      setVideoDiagnosticsEnabled(false);
      post.mockRestore();
      clock.mockRestore();
      timers.mockRestore();
    },
  };
}

test("video metrics start on opt-in for mounted streams and discard unsent data on opt-out", async () => {
  using log = capture();
  const stream = new VideoDiagnostics("camera-1", 1, "grid");
  try {
    stream.open();
    stream.data(987654);
    stream.error(VideoIssue.reader);
    expect(log.timers).not.toHaveBeenCalled();
    expect(log.post).not.toHaveBeenCalled();

    setVideoDiagnosticsEnabled(true);
    setVideoDiagnosticsEnabled(true);
    expect(log.timers).toHaveBeenCalledTimes(1);
    log.at(100);
    stream.data(500, 3);
    stream.configured(640, 480);
    stream.data(200);
    stream.drop(2);
    log.at(500);
    for (let i = 0; i < 30; i++) stream.frame(640, 480);
    await log.tick(1000);
    expect(log.post).toHaveBeenCalledTimes(1);
    expect(log.post.mock.calls[0]?.[0]).toBe("/api/diagnostics/events");
    expect(log.post.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(new Headers(log.post.mock.calls[0]?.[1]?.headers).get("X-Tapo-Diagnostics")).toBe("1");
    expect(log.post.mock.calls[0]?.[1]?.referrerPolicy).toBe("same-origin");
    expect(log.events().map((entry) => entry.event)).toEqual([
      "client_attached", "client_first_bytes", "client_decoder_ready", "client_first_frame",
    ]);
    await log.tick(10_000);
    expect(log.events().at(-1)).toEqual({
      event: "client_metrics", deviceId: "camera-1", transport: 1, quality: 1,
      bytes: 700, width: 640, height: 480, frames: 30, fps: 3, dropped: 2,
      elapsedMs: 10000, intervalMs: 10000, queue: 3,
    });
    stream.error(VideoIssue.decode);
    setVideoDiagnosticsEnabled(false);
    stream.data(1000);
    await log.tick(11_000);
    expect(log.post).toHaveBeenCalledTimes(2);
    setVideoDiagnosticsEnabled(true);
    await log.tick(12_000);
    expect(log.events().slice(5).map((entry) => entry.event)).toEqual(["client_attached"]);
  } finally {
    stream.dispose();
  }
});

test("video events distinguish a stalled decoder, relay reset and socket close", async () => {
  using log = capture();
  setVideoDiagnosticsEnabled(true);
  const stream = new VideoDiagnostics("camera-2", 1, "hd");
  stream.open();
  stream.data(188);
  await log.tick(10_000);
  await log.tick(11_000);
  stream.error(VideoIssue.decode);
  stream.error(VideoIssue.decode);
  stream.fallback(VideoIssue.decode);
  stream.reset();
  stream.data(376);
  stream.frame(1920, 1080);
  stream.reset(1006);
  stream.dispose();
  await log.tick(12_000);
  const events = log.events();
  expect(events.map((e) => e.event)).toEqual([
    "client_attached", "client_ws_open", "client_first_bytes", "client_stall", "client_metrics",
    "client_error", "client_fallback", "client_reset", "client_first_bytes", "client_first_frame",
    "client_ws_close",
  ]);
  expect(events.at(-1)).toMatchObject({ quality: 2, transport: 1, code: 1006 });
  expect(events[6]).toMatchObject({ reason: VideoIssue.decode });
  for (const event of events) {
    for (const [key, value] of Object.entries(event)) {
      if (key !== "deviceId" && key !== "event") expect(Number.isInteger(value)).toBe(true);
    }
  }
});

test("MJPEG diagnostics count loaded frames and overwritten JPEGs without sending media or close reasons", async () => {
  using log = capture();
  setVideoDiagnosticsEnabled(true);
  const img = {
    naturalWidth: 854, naturalHeight: 480, removeAttribute: mock(() => {}),
  } as unknown as HTMLImageElement;
  const socket = { close: mock(() => {}) } as unknown as WebSocket;
  const stop = attachMjpegStream(img, "camera-3", () => {}, () => socket);
  try {
    socket.onopen?.(new Event("open"));
    for (let n = 0; n < 3; n++) {
      socket.onmessage?.(new MessageEvent("message", { data: new Blob(["PRIVATE"]) }));
    }
    await log.tick(1000);
    expect(log.events().some((e) => e.event === "client_first_frame")).toBe(false);
    img.onload?.(new Event("load"));
    img.onload?.(new Event("load"));
    await log.tick(10_000);
    expect(log.events().at(-1)).toMatchObject({
      transport: 2, quality: 1, width: 854, height: 480, frames: 2, bytes: 21, dropped: 1, queue: 1,
    });
    socket.onclose?.(new CloseEvent("close", { code: 1011, reason: "PRIVATE" }));
    await log.tick(11_000);
    expect(JSON.stringify(log.events())).not.toContain("PRIVATE");
    expect(log.events().at(-1)).toMatchObject({ event: "client_ws_close", code: 1011 });
  } finally {
    stop();
  }
});

test("fMP4 observes only presented frames while enabled and cancels outstanding callbacks", async () => {
  using log = capture();
  const request = mock((_fn: VideoFrameRequestCallback) => 6);
  const cancel = mock(() => {});
  const video = {
    requestVideoFrameCallback: request, cancelVideoFrameCallback: cancel,
  } as unknown as HTMLVideoElement;
  const stream = new VideoDiagnostics("camera-4", 3, "hd", { video });
  try {
    expect(request).not.toHaveBeenCalled();
    setVideoDiagnosticsEnabled(true);
    stream.data(2500);
    stream.configured();
    await log.tick(1000);
    expect(log.events().at(-1)?.event).toBe("client_decoder_ready");
    request.mock.calls[0]![0](1000, { presentedFrames: 100, width: 1280, height: 720 } as VideoFrameCallbackMetadata);
    await log.tick(2000);
    expect(log.events().at(-1)).toMatchObject({
      event: "client_first_frame", width: 1280, height: 720, transport: 3, quality: 2,
    });
    setVideoDiagnosticsEnabled(false);
    expect(cancel).toHaveBeenCalledWith(6);
  } finally {
    stream.dispose();
  }
});

test("diagnostics bound the queue and send at most one batch per second", async () => {
  using log = capture();
  setVideoDiagnosticsEnabled(true);
  const stream = new VideoDiagnostics("camera-5", 1, "grid");
  for (let i = 0; i < 500; i++) stream.reset();
  stream.dispose();
  await log.tick(1000);
  expect(log.events()).toHaveLength(48);
  for (let i = 2; i < 11; i++) await log.tick(i * 1000);
  expect(log.events()).toHaveLength(384);
  expect(log.post).toHaveBeenCalledTimes(8);
});
