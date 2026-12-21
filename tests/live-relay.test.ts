import { describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { type RelayDiagnosis, RelayEnd, relayRetryDelayMs } from "../src/server/live-relay";
import { StreamManager } from "../src/server/stream-manager";
import { TapoCloudClient, TapoCloudError } from "../src/server/tapo-cloud";
import type { CameraMeta } from "../src/shared/types";

class MockRelay extends EventEmitter {
  destroyed = false;
  writes: string[] = [];

  write(data: Buffer) {
    this.writes.push(data.toString("ascii"));
    return true;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("close");
  }

  respond(status = "200 OK") {
    this.emit("data", Buffer.from(`HTTP/1.1 ${status}\r\n\r\n`));
  }

  part(payload: Buffer, headers = "Content-Type: video/mp2t") {
    const head = `----device-stream-boundary--\r\n${headers}\r\nContent-Length: ${payload.length}\r\n\r\n`;
    this.emit("data", Buffer.concat([Buffer.from(head), payload, Buffer.from("\r\n")]));
  }

  control(code: number) {
    const json = JSON.stringify({ type: "response", params: { error_code: code, session_id: "abc" } });
    this.part(Buffer.from(json), "Content-Type: application/json");
  }
}

function pes(video: boolean) {
  const packet = Buffer.alloc(188, 0xff);
  packet.set([
    0x47, video ? 0x41 : 0x40, video ? 0x00 : 0x45, 0x10,
    0, 0, 1, video ? 0xe0 : 0xc0, 0, video ? 0 : 178,
    0x80, 0x80, 5, 0x21, 0, 1, 0, 1,
  ]);
  if (video) packet.set([0, 0, 1, 0x65, 0x88, 0x84], 18);
  return packet;
}

const video = pes(true);
const audio = pes(false);

function grid(count = 1, options: ConstructorParameters<typeof StreamManager>[4] = {}, allocationError?: Error) {
  const requests: string[] = [];
  const sockets = new Map<string, MockRelay>();
  const chunks: Buffer[] = [];
  const client = {
    async requestRelay(...[, , device, opts]: Parameters<TapoCloudClient["requestRelay"]>) {
      requests.push(device.deviceId);
      if (allocationError) throw allocationError;
      opts.onHttpStatus?.(200);
      return { playerId: device.deviceId };
    },
    openRelayTls({ playerId }: { playerId: string }) {
      const socket = new MockRelay();
      sockets.set(playerId, socket);
      return socket;
    },
  } as unknown as TapoCloudClient;
  const manager = new StreamManager(
    client,
    () => ({ baseUrl: "https://cloud.example", token: "test" }),
    () => ({ gridFps: 1, gridResolution: "VGA", gridTransport: "webcodecs", autoCycleSeconds: 0, language: "en" }),
    async () => false,
    { ffmpegPath: null, ...options },
  );
  const cameras: CameraMeta[] = Array.from({ length: count }, (_, i) => ({
    deviceId: String(i), alias: `Cam ${i}`, deviceName: "Tapo", deviceModel: "C200",
    deviceType: "SMART.IPCAMERA", deviceHwVer: "1", fwVer: "1", deviceRegion: "eu",
    accessPlatform: "IOT", appServerUrl: "https://cloud.example", rawStatus: 1,
  }));
  manager.syncCameras(cameras);
  const unsubscribe = cameras.map(({ deviceId }) =>
    manager.subscribeTs(deviceId, "grid", (kind, data) => {
      if (kind === "chunk") chunks.push(data);
    }),
  );
  return {
    manager, requests, sockets, chunks, unsubscribe,
    socket: (i = 0) => sockets.get(String(i))!,
    status: (i = 0) => manager.getAllTelemetry()[String(i)]!,
    starts: () => manager.getLogs().filter((l) => l.messageKey === "stream_started"),
    [Symbol.dispose]() {
      for (const stop of unsubscribe) stop();
      manager.stopAll();
    },
  };
}

function recorder() {
  const entries: { deviceId: string; event: string; fields: Record<string, number> }[] = [];
  const diagnose: RelayDiagnosis = (deviceId, event, fields) => entries.push({ deviceId, event, fields });
  const get = (event: string, deviceId = "0") =>
    entries.find((e) => e.event === event && e.deviceId === deviceId)?.fields;
  return { entries, diagnose, get };
}

describe("live relay", () => {
  test("diagnostics distinguish local stops and remote closes without recording relay data", async () => {
    const { diagnose, entries, get } = recorder();
    using g = grid(2, { diagnose });
    await nextTurn();
    const socket = g.socket();
    socket.emit("connect");
    socket.emit("secureConnect");
    socket.respond();
    socket.control(0);
    socket.part(audio, "X-Data-Sequence: 10\r\nX-Session-Id: private");
    socket.part(video, "X-Data-Sequence: 12");
    socket.destroy();
    await nextTurn();
    g.manager.stopAll();
    expect(entries.filter((e) => e.deviceId === "0").map((e) => e.event)).toEqual([
      "relay_queue", "relay_start", "relay_alloc", "relay_tcp", "relay_tls",
      "relay_first_byte", "relay_http", "relay_first_part", "relay_video",
      "relay_keyframe", "relay_end", "relay_retry",
    ]);
    expect(get("relay_start")).toMatchObject({ attempt: 1, subscribers: 1, hd: 0 });
    expect(get("relay_alloc")?.status).toBe(200);
    expect(get("relay_end")).toMatchObject({
      reason: RelayEnd.Remote, intended: 0, bytes: 376, parts: 3, controls: 1, acks: 1, gaps: 1, unacked: 1,
    });
    expect(get("relay_retry")?.retryMs).toBeGreaterThanOrEqual(2000);
    expect(get("relay_end", "1")).toMatchObject({ reason: RelayEnd.Intended, intended: 1, videoAgeMs: -1 });
    expect(entries.every(({ fields }) => Object.values(fields).every(Number.isSafeInteger))).toBe(true);
    expect(JSON.stringify(entries)).not.toContain("private");
  });

  test("categorizes transport failures and ignores a failing diagnostic sink", async () => {
    const { diagnose, get } = recorder();
    using g = grid(1, { diagnose(...args) {
      diagnose(...args);
      throw new Error("storage unavailable");
    } });
    await nextTurn();
    g.socket().respond();
    g.socket().part(video);
    expect(g.chunks).toHaveLength(1);
    g.socket().emit("error", Object.assign(new Error("network"), { code: "ECONNRESET" }));
    await nextTurn();
    expect(get("relay_end")).toMatchObject({ reason: RelayEnd.Transport, code: 3 });
  });

  test("distinguishes allocation errors and timeouts before TLS", async () => {
    for (const [failure, reason, code] of [
      [new TapoCloudError("private", -40401), RelayEnd.Cloud, -40401],
      [new DOMException("private", "TimeoutError"), RelayEnd.AllocationTimeout, 0],
    ] as const) {
      const { diagnose, entries, get } = recorder();
      using g = grid(1, { diagnose }, failure);
      await nextTurn();
      expect(g.sockets.size).toBe(0);
      expect(get("relay_alloc")).toMatchObject({ status: 0, code });
      expect(get("relay_end")).toMatchObject({ reason, code });
      expect(JSON.stringify(entries)).not.toContain("private");
    }
  });

  test("shares one service lookup per session and retries a failed lookup", async () => {
    const client = new TapoCloudClient(join(import.meta.dir, "../certs/tapo-cloud-roots.pem"));
    let lookups = 0;
    let requests = 0;
    const network = spyOn(globalThis, "fetch").mockImplementation((async (url) => {
      if (String(url).includes("getAppServiceUrl")) {
        if (++lookups === 1) throw new Error("offline");
        return Response.json({ result: { serviceUrls: { "cipc.api.cloud": "https://relay.example" } } });
      }
      requests++;
      return Response.json({ result: { relayUrl: "https://relay.example/test", relayToken: "test" } });
    }) as typeof fetch);
    const request = () => client.requestRelay(
      "https://cloud.example", "token", { deviceId: "cam" } as CameraMeta,
      { resolution: "VGA", streamType: 0 },
    );
    try {
      await expect(Promise.all([request(), request()])).rejects.toThrow("offline");
      await Promise.all(Array.from({ length: 16 }, request));
      expect(lookups).toBe(2);
      expect(requests).toBe(16);
      client.resetServiceCache();
      await request();
      expect(lookups).toBe(3);
    } finally {
      network.mockRestore();
    }
  });

  test("spreads repeated attempts out and caps the wait at one minute", () => {
    const upperBounds = [2500, 5000, 10000, 20000, 40000, 60000, 60000];
    upperBounds.forEach((upper, index) => {
      const delay = relayRetryDelayMs(index + 1);
      expect(delay).toBeGreaterThanOrEqual(upper * 0.8);
      expect(delay).toBeLessThanOrEqual(upper);
    });
  });

  test("a control-only connection times out and releases a startup slot", async () => {
    const { diagnose, get } = recorder();
    using g = grid(5, { videoTimeoutMs: 50, diagnose });
    await nextTurn();
    const socket = g.socket();
    socket.respond();
    socket.control(0);
    socket.part(audio);
    await Bun.sleep(100);
    expect(socket.destroyed).toBe(true);
    expect(g.status().lastError).toContain("No video");
    expect(g.requests).toContain("4");
    expect(g.starts()).toHaveLength(0);
    expect(get("relay_end")).toMatchObject({ reason: RelayEnd.VideoTimeout, videoAgeMs: -1 });
    expect(get("relay_start", "4")?.waitMs).toBeGreaterThan(0);
  });

  test("switching to HD interrupts a failed grid connection's retry delay", async () => {
    using g = grid();
    await nextTurn();
    g.socket().respond("500 Internal Server Error");
    await nextTurn();
    expect(g.manager.getLogs()[0]?.messageKey).toBe("stream_retry");
    const stop = g.manager.subscribeTs("0", "hd", () => {});
    await nextTurn();
    expect(g.requests).toHaveLength(2);
    g.socket().respond();
    g.socket().part(video);
    expect(g.status().resolution).toBe("HD");
    expect(g.status().status).toBe("streaming");
    expect(g.status().lastError).toBeNull();
    stop();
  });

  test("does not relaunch a failed decoder per packet or stop a working TS subscriber", async () => {
    let launches = 0;
    const { diagnose, get } = recorder();
    const spawn = spyOn(Bun, "spawn").mockImplementation((() => {
      launches++;
      return {
        stdin: { write() {} },
        stdout: new ReadableStream({
          start(controller) {
            controller.enqueue(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9));
            controller.close();
          },
        }),
        exited: nextTurn().then(() => 1),
      };
    }) as unknown as typeof Bun.spawn);
    try {
      using g = grid(1, { ffmpegPath: "test-ffmpeg", diagnose });
      const stop = g.manager.subscribeMjpeg("0", () => {});
      await nextTurn();
      const socket = g.socket();
      socket.respond();
      for (let i = 0; i < 6; i++) {
        socket.part(video);
        await nextTurn();
      }
      expect(launches).toBe(1);
      expect(get("relay_ffmpeg_start")?.kind).toBe(1);
      expect(get("relay_ffmpeg_output")?.bytes).toBe(4);
      expect(get("relay_ffmpeg_exit")).toMatchObject({ kind: 1, code: 1, intended: 0 });
      expect(g.status().lastError).toContain("FFmpeg");
      expect(g.chunks).toHaveLength(6);
      stop();
      expect(g.status().status).toBe("streaming");
      expect(g.status().lastError).toBeNull();
    } finally {
      spawn.mockRestore();
    }
  });

  test("does not keep a feed marked as streaming after a control message ends it", async () => {
    using g = grid();
    await nextTurn();
    const socket = g.socket();
    socket.respond();
    socket.part(video);
    socket.part(Buffer.from(JSON.stringify({
      type: "notification", params: { event_type: "stream_status", status: "finished" },
    })), "Content-Type: application/json");
    await nextTurn();
    expect(socket.destroyed).toBe(true);
    expect(g.status().status).toBe("error");
    expect(g.status().kbps).toBe(0);
    expect(g.chunks).toHaveLength(1);
  });

  for (const status of ["404 Not Found", "500 Internal Server Error"]) {
    test(`reports relay HTTP ${status} without announcing a stream`, async () => {
      const { diagnose, get } = recorder();
      using g = grid(1, { diagnose });
      await nextTurn();
      g.socket().respond(status);
      await nextTurn();
      expect(g.status().status).toBe("error");
      expect(g.status().lastError).toContain(status);
      expect(g.socket().destroyed).toBe(true);
      expect(g.starts()).toHaveLength(0);
      expect(get("relay_end")).toMatchObject({ reason: RelayEnd.Http, status: parseInt(status, 10) });
    });
  }

  test("surfaces camera rejection before any video", async () => {
    const { diagnose, get } = recorder();
    using g = grid(1, { diagnose });
    await nextTurn();
    const socket = g.socket();
    socket.respond();
    socket.control(-52405);
    await nextTurn();
    expect(g.status().status).toBe("error");
    expect(g.status().lastError).toContain("-52405");
    expect(g.status().bytesTotal).toBe(0);
    expect(g.starts()).toHaveLength(0);
    expect(socket.destroyed).toBe(true);
    expect(get("relay_end")).toMatchObject({ reason: RelayEnd.Control, code: -52405 });
  });

  test("starts only on video, forwards TS packets and acknowledges sequence 10", async () => {
    using g = grid();
    await nextTurn();
    const socket = g.socket();
    socket.respond();
    socket.control(0);
    expect(g.status().bytesTotal).toBe(0);
    socket.part(audio);
    expect(g.status().status).toBe("connecting");
    expect(g.status().lastFrameAt).toBeNull();
    expect(g.starts()).toHaveLength(0);
    socket.part(video, "Content-Type: video/mp2t\r\nX-Session-Id: abc\r\nX-Data-Sequence: 10");
    expect(g.status().status).toBe("streaming");
    expect(g.status().lastFrameAt).toBeNumber();
    expect(g.status().connectLatencyMs).toBeNumber();
    expect(g.chunks.at(-1)).toEqual(video);
    expect(socket.writes.join("")).toContain("X-Data-Received: 10\r\n");
    expect(socket.writes.join("")).toContain("X-Session-Id: abc\r\n");
    socket.part(video);
    expect(g.starts()).toHaveLength(1);
  });

  test("starts four at once, skips cancelled cameras and frees slots on video or error", async () => {
    using g = grid(9);
    await nextTurn();
    expect(g.requests).toEqual(["0", "1", "2", "3"]);
    g.unsubscribe[4]!();
    g.socket().respond();
    g.socket().control(0);
    g.socket().part(audio);
    await nextTurn();
    expect(g.requests).toHaveLength(4);
    g.socket().part(video);
    await nextTurn();
    expect(g.requests.at(-1)).toBe("5");
    g.socket(1).respond("500 Internal Server Error");
    await nextTurn();
    expect(g.requests).toEqual(["0", "1", "2", "3", "5", "6"]);
    expect(g.socket().destroyed).toBe(false);
    expect(g.status().status).toBe("streaming");
    expect(g.status(1).status).toBe("error");
  });

  test("four silent relays cannot hold back a healthy camera until the video timeout", async () => {
    using g = grid(9);
    await nextTurn();
    expect(g.requests).toHaveLength(4);
    await Bun.sleep(3200);
    expect(g.requests).toHaveLength(8);
    const late = g.socket(0);
    expect(late.destroyed).toBe(false);
    late.respond();
    late.part(video);
    await nextTurn();
    expect(g.status(0).status).toBe("streaming");
    // The late reply must not free a slot already handed to the second batch.
    expect(g.requests).toHaveLength(8);
    g.socket(4).respond();
    g.socket(4).part(video);
    await nextTurn();
    expect(g.status(4).status).toBe("streaming");
    expect(g.requests).toHaveLength(9);
  });

  test("stopAll closes active relays and cancels queued starts even with listeners attached", async () => {
    using g = grid(8);
    await nextTurn();
    const active = [...g.sockets.values()];
    expect(active.length).toBeGreaterThan(0);
    g.manager.stopAll();
    await nextTurn();
    expect(g.requests).toHaveLength(active.length);
    expect(active.every((s) => s.destroyed)).toBe(true);
  });
});
