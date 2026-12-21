import { VideoDiagnostics, VideoIssue } from "./video-diagnostics";

// A multipart HTTP request per tile can exhaust the origin's HTTP/1 connection pool.
// Prefer one JPEG per WebSocket message, retaining HTTP for proxies without upgrades.
export function attachMjpegStream(
  img: HTMLImageElement,
  deviceId: string,
  setLoaded: (loaded: boolean) => void,
  openSocket = (path: string) =>
    new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${path}`),
  webCodecsUnavailable = false,
): () => void {
  const id = encodeURIComponent(deviceId);
  const diagnostics = new VideoDiagnostics(deviceId, 2, "grid", { unavailable: webCodecsUnavailable });
  let socket: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let currentUrl = "";
  let latest: Blob | null = null;

  const releaseFrame = () => {
    if (currentUrl) URL.revokeObjectURL(currentUrl);
    currentUrl = "";
  };

  const showLatest = () => {
    if (currentUrl || !latest) return;
    currentUrl = URL.createObjectURL(latest.slice(0, latest.size, "image/jpeg"));
    latest = null;
    img.src = currentUrl;
  };

  const clearImage = () => {
    img.onload = img.onerror = null;
    img.removeAttribute("src");
    latest = null;
    releaseFrame();
  };

  const reconnect = () => {
    clearImage();
    setLoaded(false);
    retry = setTimeout(connect, 2500);
  };

  const useHttp = () => {
    diagnostics.fallback(VideoIssue.httpFallback);
    img.onload = () => {
      diagnostics.frame(img.naturalWidth, img.naturalHeight);
      setLoaded(true);
    };
    img.onerror = () => {
      diagnostics.error(VideoIssue.jpeg);
      diagnostics.reset();
      reconnect();
    };
    img.src = `/api/stream/${id}/mjpeg?v=${Date.now()}`;
  };

  function connect() {
    let opened = false;
    try {
      socket = openSocket(`/ws/mjpeg/${id}`);
    } catch {
      diagnostics.error(VideoIssue.socket);
      useHttp();
      return;
    }
    socket.binaryType = "blob";
    socket.onopen = () => {
      diagnostics.open();
      opened = true;
    };
    socket.onerror = () => diagnostics.error(VideoIssue.socket);
    socket.onclose = ({ code }) => {
      diagnostics.reset(code);
      socket = null;
      if (opened) reconnect();
      else useHttp();
    };
    socket.onmessage = ({ data }) => {
      if (!(data instanceof Blob)) return;
      diagnostics.data(data.size, currentUrl ? 1 : 0);
      if (latest) diagnostics.drop();
      // Keep at most one waiting frame while the image element decodes.
      latest = data;
      showLatest();
    };
    const finishFrame = (loaded: boolean) => {
      if (loaded) diagnostics.frame(img.naturalWidth, img.naturalHeight);
      else diagnostics.error(VideoIssue.jpeg);
      setLoaded(loaded);
      releaseFrame();
      showLatest();
    };
    img.onload = () => finishFrame(true);
    img.onerror = () => finishFrame(false);
  }

  setLoaded(false);
  connect();
  return () => {
    diagnostics.dispose();
    clearTimeout(retry);
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close();
    }
    clearImage();
  };
}
