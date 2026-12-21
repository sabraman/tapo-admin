import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTapoServer } from "../src/server/app";
import { AppStorage } from "../src/server/storage";
import { TapoCloudClient, TapoCloudError } from "../src/server/tapo-cloud";
import type { CameraMeta, DiagnosticStatus } from "../src/shared/types";

const camera: CameraMeta = {
  deviceId: "private-id", alias: "private-alias", deviceName: "Tapo", deviceModel: "C200",
  deviceType: "SMART.IPCAMERA", deviceHwVer: "1", fwVer: "1", deviceRegion: "eu",
  accessPlatform: "IOT", appServerUrl: "https://private.example", rawStatus: 1,
};
const frame = { deviceId: camera.deviceId, event: "client_first_frame", frames: 1, transport: 1, quality: 1 };
const routes = ["", "/start", "/events", "/stop", "/export"];

function fixture({ desktopApp = true, loggedIn = true } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "tapo-diagnostic-routes-"));
  const storage = new AppStorage(dataDir, { directDataDir: true });
  if (loggedIn) {
    storage.saveSession({
      email: "private@example.com", token: "private-token", terminalUuid: "private-terminal",
      regionCode: "EU", baseUrl: camera.appServerUrl, terminalBound: true, savedAt: Date.now(),
    });
  }
  // Only test requests use the real fetch, addressed to the ephemeral loopback server.
  const localFetch = globalThis.fetch;
  const network = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
  const list = spyOn(TapoCloudClient.prototype, "listCamerasAndFamilies")
    .mockResolvedValue({ cameras: [camera], families: [] });
  const login = spyOn(TapoCloudClient.prototype, "login")
    .mockResolvedValue({ kind: "authenticated", token: "new-token", baseUrl: camera.appServerUrl });
  const cleanup = () => {
    login.mockRestore();
    list.mockRestore();
    network.mockRestore();
    rmSync(dataDir, { recursive: true, force: true });
  };
  let app: ReturnType<typeof startTapoServer>;
  try {
    app = startTapoServer({
      hostname: "127.0.0.1", port: 0, desktopApp, dataDir, directDataDir: true, accessPassword: "test",
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  const request = (path: string, body?: unknown, changes: Record<string, string | null> = {}) => {
    const headers = new Headers({
      Authorization: "Bearer test", "X-Tapo-Diagnostics": "1", "Content-Type": "application/json",
    });
    for (const [name, value] of Object.entries(changes)) {
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    }
    return localFetch(app.url + "/api/" + path, {
      method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body), redirect: "error",
    });
  };
  const route = (suffix: string, headers?: Record<string, string | null>) =>
    request("diagnostics" + suffix, suffix === "" || suffix === "/export" ? undefined : {}, headers);
  const status = async (suffix = ""): Promise<DiagnosticStatus> => {
    const response = await route(suffix, { Origin: app.url });
    expect(response.ok).toBe(true);
    return await response.json() as DiagnosticStatus;
  };
  return {
    request, route, status, list, network,
    [Symbol.dispose]() {
      app.stop();
      cleanup();
    },
  };
}

describe("desktop diagnostics routes", () => {
  test("are absent in web mode even with a session", async () => {
    using app = fixture({ desktopApp: false });
    for (const path of routes) expect((await app.route(path)).status).toBe(404);
  });

  test("require a cloud session", async () => {
    using app = fixture({ loggedIn: false });
    for (const path of routes) expect((await app.route(path)).status).toBe(401);
  });

  test("enforce the access gate, diagnostics header, request origin and JSON media type", async () => {
    using app = fixture();
    for (const path of routes) {
      expect((await app.route(path, { Authorization: null })).status).toBe(401);
      expect((await app.route(path, { "X-Tapo-Diagnostics": null })).status).toBe(403);
      expect((await app.route(path, { Origin: "https://other.example" })).status).toBe(403);
    }
    for (const path of ["/start", "/stop", "/events"]) {
      const { status } = await app.route(path, { "Content-Type": "text/plain" });
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(500);
    }
    expect((await app.status()).active).toBe(false);
    expect(app.network).not.toHaveBeenCalled();
  });

  test("exports only allowed, pseudonymized events recorded while active", async () => {
    using app = fixture();
    expect(await app.status()).toMatchObject({ active: false, id: null });
    const submit = (...events: unknown[]) => app.request("diagnostics/events", { events });
    expect((await submit({ ...frame, frames: 10 })).status).toBe(409);
    const start = await app.status("/start");
    expect(start.active).toBe(true);
    expect(start.id).toBeTruthy();
    expect(start.endsAt).toBeGreaterThan(Date.now());
    const sent = await submit(
      { ...frame, privateField: 29, alias: camera.alias, code: "private-token", queue: 4.5, camera: 999 },
      { ...frame, deviceId: "other", frames: 2 },
      { ...frame, event: "client_unknown_event" },
      { ...frame, event: "relay_end" },
    );
    expect(sent.ok).toBe(true);
    const stopped = await app.status("/stop");
    expect(stopped.active).toBe(false);
    expect((await submit({ ...frame, frames: 20 })).status).toBe(409);
    const download = await app.route("/export");
    expect(download.ok).toBe(true);
    expect(download.headers.get("content-type")).toContain("application/x-ndjson");
    expect(download.headers.get("cache-control")).toContain("no-store");
    expect(download.headers.get("content-disposition")).toContain(`tapo-diagnostics-${start.id}.ndjson`);
    const text = await download.text();
    expect(text).not.toMatch(/private|unknown_event|relay_end|deviceId/);
    const records = text.trim().split("\n").map((line) => JSON.parse(line));
    const frames = records.filter((e) => e.event === "client_first_frame");
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ frames: 1, camera: stopped.cameraNumbers[camera.deviceId] });
    expect(frames[0].camera).toBeNumber();
    expect(frames[0]).not.toHaveProperty("code");
    expect(frames[0]).not.toHaveProperty("queue");
    expect(app.network).not.toHaveBeenCalled();
  });

  test("rejects malformed or oversized event batches without retaining partial data", async () => {
    using app = fixture();
    const { pending } = await app.status("/start");
    const submit = (events: unknown) => app.request("diagnostics/events", { events });
    expect((await submit(frame)).status).toBe(400);
    expect((await submit(Array(49).fill(frame))).status).toBe(400);
    expect((await submit([{ ...frame, extra: "x".repeat(65536) }])).status).toBe(413);
    expect((await app.status()).pending).toBe(pending);
  });

  test("locking the dashboard stops collection", async () => {
    using app = fixture();
    expect((await app.status("/start")).active).toBe(true);
    expect((await app.request("access/lock", {})).ok).toBe(true);
    expect((await app.status()).active).toBe(false);
  });

  for (const cause of ["logout", "expired session"]) {
    test(`${cause} clears diagnostic history before the next login`, async () => {
      using app = fixture();
      const session = await app.status("/start");
      expect(session.active).toBe(true);
      await app.request("diagnostics/events", { events: [frame] });
      if (cause === "logout") {
        expect((await app.request("auth/logout", {})).ok).toBe(true);
      } else {
        app.list.mockRejectedValueOnce(new TapoCloudError("expired", -20651, true));
        expect((await app.request("cameras/refresh", {})).status).toBe(401);
      }
      expect((await app.route("")).status).toBe(401);
      const login = await app.request("auth/login", { email: "next@example.com", password: "test" });
      expect(login.ok).toBe(true);
      expect(await app.status()).toMatchObject({ active: false, id: null, pending: 0, cameraNumbers: {} });
      const exported = await app.route("/export");
      expect(exported.status).toBe(404);
      expect(await exported.text()).not.toContain("client_first_frame");
    });
  }
});
