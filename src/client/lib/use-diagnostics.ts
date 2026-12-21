import { useCallback, useEffect, useRef, useState } from "react";
import type { DiagnosticStatus } from "../../shared/types";
import { api } from "./api";
import { setVideoDiagnosticsEnabled } from "./video-diagnostics";

const headers = { "X-Tapo-Diagnostics": "1" };

export function useDiagnostics(available: boolean) {
  const [status, setStatus] = useState<DiagnosticStatus | null>(null);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState(false);
  const current = useRef<AbortController | null>(null);

  const sync = useCallback(async (action?: "start" | "stop") => {
    if (!available || (current.current && !action)) return;
    // A previous status poll must not overwrite an explicit start or stop.
    current.current?.abort();
    const request = new AbortController();
    current.current = request;
    if (action) setChanging(true);
    const timeout = setTimeout(() => request.abort(), 8000);
    try {
      const next = await api<DiagnosticStatus>(action ? `/api/diagnostics/${action}` : "/api/diagnostics", {
        headers,
        cache: "no-store",
        redirect: "error",
        signal: request.signal,
        ...(action && { method: "POST", body: "{}" }),
      });
      if (current.current !== request) return;
      setStatus(next.active && next.endsAt <= Date.now() ? { ...next, active: false } : next);
      setError(false);
    } catch {
      if (current.current === request) setError(true);
    } finally {
      clearTimeout(timeout);
      if (current.current === request) {
        current.current = null;
        setChanging(false);
      }
    }
  }, [available]);

  useEffect(() => {
    if (available) void sync();
    else {
      setStatus(null);
      setChanging(false);
      setError(false);
    }
    return () => {
      current.current?.abort();
      current.current = null;
    };
  }, [available, sync]);

  useEffect(() => {
    if (!available) return;
    if (!status?.active) {
      if (!error) return;
      // Reconcile a lost response once, in case the start reached the local server.
      const retry = setTimeout(() => void sync(), 8000);
      return () => clearTimeout(retry);
    }
    const poll = setInterval(() => void sync(), 3000);
    return () => clearInterval(poll);
  }, [available, status?.active, error, sync]);

  const deadline = available && status?.active ? status.endsAt : 0;
  useEffect(() => {
    if (!deadline) return;
    const remaining = deadline - Date.now();
    if (remaining > 0) setVideoDiagnosticsEnabled(true);
    const end = setTimeout(() => {
      setVideoDiagnosticsEnabled(false);
      setStatus((prev) => prev?.endsAt === deadline ? { ...prev, active: false } : prev);
      void sync();
    }, Math.max(0, remaining));
    return () => {
      clearTimeout(end);
      setVideoDiagnosticsEnabled(false);
    };
  }, [deadline, sync]);

  return {
    status,
    changing,
    error,
    toggle: () => sync(!status ? undefined : status.active ? "stop" : "start"),
  };
}

export async function exportDiagnostics(id: string) {
  const response = await fetch("/api/diagnostics/export", { headers, cache: "no-store", redirect: "error" });
  if (!response.ok) throw new Error();
  const link = document.createElement("a");
  link.href = URL.createObjectURL(await response.blob());
  link.download = `tapo-diagnostics-${id}.ndjson`;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
  }
}
