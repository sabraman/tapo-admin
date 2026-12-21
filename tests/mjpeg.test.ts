import { expect, mock, test } from "bun:test";
import { resolveObjectURL } from "node:buffer";
import { attachMjpegStream } from "../src/client/lib/mjpeg";

function setup() {
  const img = { src: "", removeAttribute: mock(() => {}) } as unknown as HTMLImageElement;
  const socket = { close: mock(() => {}) } as unknown as WebSocket;
  const open = mock((_path: string) => socket);
  const loaded = mock((_value: boolean) => {});
  const stop = attachMjpegStream(img, "cam 1", loaded, open);
  const send = (frame: string) =>
    socket.onmessage?.(new MessageEvent("message", { data: new Blob([frame]) }));
  return { img, socket, open, loaded, stop, send };
}

test("MJPEG keeps only the newest waiting JPEG and releases image URLs", async () => {
  const { img, socket, open, loaded, stop, send } = setup();
  expect(open).toHaveBeenCalledWith("/ws/mjpeg/cam%201");
  socket.onopen?.(new Event("open"));
  send("first");
  const firstUrl = img.src;
  send("middle");
  send("last");
  expect(img.src).toBe(firstUrl);
  img.onload?.(new Event("load"));
  expect(resolveObjectURL(firstUrl)).toBeUndefined();
  expect(await resolveObjectURL(img.src)?.text()).toBe("last");
  expect(loaded).toHaveBeenLastCalledWith(true);
  const lastUrl = img.src;
  stop();
  expect(resolveObjectURL(lastUrl)).toBeUndefined();
  expect(socket.close).toHaveBeenCalled();
  expect(socket.onmessage).toBeNull();
  expect(img.onload).toBeNull();
});

test("MJPEG uses multipart HTTP only when WebSocket upgrade fails", () => {
  const rejected = setup();
  rejected.socket.onclose?.(new CloseEvent("close"));
  expect(rejected.img.src).toStartWith("/api/stream/cam%201/mjpeg?");
  rejected.stop();

  const interrupted = setup();
  interrupted.socket.onopen?.(new Event("open"));
  interrupted.send("frame");
  interrupted.img.onload?.(new Event("load"));
  interrupted.socket.onclose?.(new CloseEvent("close"));
  expect(interrupted.img.src).not.toContain("/api/stream/");
  expect(interrupted.loaded).toHaveBeenLastCalledWith(false);
  interrupted.stop();
});
