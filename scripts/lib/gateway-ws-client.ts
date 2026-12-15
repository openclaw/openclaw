import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { rawDataToString } from "../../packages/gateway-client/src/websocket-data.ts";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";

type GatewayReqFrame = { type: "req"; id: string; method: string; params?: unknown };
type GatewayResFrame = {
  type: "res";
  id: string;
  ok: boolean;
  payload?: unknown;
  error?: unknown;
};
type GatewayEventFrame = { type: "event"; event: string; seq?: number; payload?: unknown };
type GatewayFrame =
  | GatewayReqFrame
  | GatewayResFrame
  | GatewayEventFrame
  | { type: string; [key: string]: unknown };

export function createArgReader(argv = process.argv.slice(2)) {
  const get = (flag: string) => {
    const idx = argv.indexOf(flag);
    if (idx !== -1 && idx + 1 < argv.length) {
      return argv[idx + 1];
    }
    return undefined;
  };
  const has = (flag: string) => argv.includes(flag);
  return { argv, get, has };
}

export function resolveGatewayUrl(urlRaw: string): URL {
  const url = new URL(urlRaw.includes("://") ? urlRaw : `wss://${urlRaw}`);
  if (!url.port) {
    url.port = url.protocol === "wss:" ? "443" : "80";
  }
  return url;
}

export function createGatewayWsClient(params: {
  url: string;
  origin?: string;
  headers?: Record<string, string>;
  handshakeTimeoutMs?: number;
  openTimeoutMs?: number;
  openTimeoutMessage?: string;
  onEvent?: (evt: GatewayEventFrame) => void;
}) {
  const ws = new WebSocket(params.url, {
    handshakeTimeout: params.handshakeTimeoutMs ?? 8000,
    ...(params.origin ? { origin: params.origin } : {}),
    ...(params.headers ? { headers: params.headers } : {}),
  });
  ws.binaryType = "nodebuffer";
  const pending = new Map<
    string,
    {
      resolve: (res: GatewayResFrame) => void;
      reject: (err: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();

  const rejectPending = (error: Error) => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timeout);
      waiter.reject(error);
    }
    pending.clear();
  };

  const requestOnce = (method: string, paramsObj?: unknown, timeoutMs = 12_000) =>
    new Promise<GatewayResFrame>((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) {
        reject(new Error(`gateway websocket is not open for ${method}`));
        return;
      }
      const id = randomUUID();
      const frame: GatewayReqFrame = { type: "req", id, method, params: paramsObj };
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timeout });
      try {
        ws.send(JSON.stringify(frame), (err) => {
          if (!err) {
            return;
          }
          const waiter = pending.get(id);
          if (!waiter) {
            return;
          }
          pending.delete(id);
          clearTimeout(waiter.timeout);
          waiter.reject(err instanceof Error ? err : new Error(String(err)));
        });
      } catch (err) {
        pending.delete(id);
        clearTimeout(timeout);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

  const request = async (
    method: string,
    paramsObj?: unknown,
    timeoutMs = 12_000,
    options?: { retryStartup?: boolean },
  ) => {
    if (!options?.retryStartup) {
      const deadline = performance.now() + timeoutMs;
      const response = await requestOnce(method, paramsObj, timeoutMs);
      const error = response.error;
      if (
        method !== "chat.history" ||
        response.ok ||
        !isRecord(error) ||
        error.retryable !== true ||
        typeof error.retryAfterMs !== "number" ||
        !Number.isFinite(error.retryAfterMs) ||
        error.retryAfterMs < 0 ||
        error.retryAfterMs >= deadline - performance.now()
      ) {
        return response;
      }
      const retryAfterMs = error.retryAfterMs;
      console.warn(`HISTORY RETRY chat.history: retryAfterMs=${retryAfterMs}`);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, retryAfterMs);
      });
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) {
        return response;
      }
      return requestOnce(method, paramsObj, remainingMs);
    }
    const deadline = performance.now() + Math.min(timeoutMs, 120_000);
    for (;;) {
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) {
        throw new Error(`${method}: gateway startup did not settle within the request deadline`);
      }
      const response = await requestOnce(method, paramsObj, remainingMs);
      const error = response.error;
      if (
        response.ok ||
        !isRecord(error) ||
        error.code !== "UNAVAILABLE" ||
        error.retryable !== true ||
        !isRecord(error.details) ||
        error.details.reason !== "startup-sidecars" ||
        typeof error.retryAfterMs !== "number" ||
        !Number.isFinite(error.retryAfterMs) ||
        error.retryAfterMs <= 0
      ) {
        return response;
      }
      const waitMs = Math.min(error.retryAfterMs, Math.max(0, deadline - performance.now()));
      console.warn(
        `STARTUP RETRY ${method}: startup-sidecars; retryAfterMs=${error.retryAfterMs}; waitMs=${waitMs}`,
      );
      await new Promise<void>((resolve) => {
        setTimeout(resolve, waitMs);
      });
    }
  };

  const waitOpen = () =>
    new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(t);
        ws.off("open", onOpen);
        ws.off("error", onError);
        ws.off("close", onClose);
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const onClose = (code: number, reason: Buffer) => {
        cleanup();
        const suffix = reason.length > 0 ? `: ${reason.toString("utf8")}` : "";
        reject(new Error(`closed before open (${code})${suffix}`));
      };
      const t = setTimeout(() => {
        cleanup();
        ws.terminate();
        reject(new Error(params.openTimeoutMessage ?? "ws open timeout"));
      }, params.openTimeoutMs ?? 8000);
      ws.once("open", onOpen);
      ws.once("error", onError);
      ws.once("close", onClose);
    });

  ws.on("message", (data) => {
    const text = rawDataToString(data);
    let frame: GatewayFrame | null;
    try {
      frame = JSON.parse(text) as GatewayFrame;
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object" || !("type" in frame)) {
      return;
    }
    if (frame.type === "res") {
      const res = frame as GatewayResFrame;
      const waiter = pending.get(res.id);
      if (waiter) {
        pending.delete(res.id);
        clearTimeout(waiter.timeout);
        waiter.resolve(res);
      }
      return;
    }
    if (frame.type === "event") {
      const evt = frame as GatewayEventFrame;
      params.onEvent?.(evt);
    }
  });
  ws.on("close", (code, reason) => {
    const suffix = reason.length > 0 ? `: ${reason.toString("utf8")}` : "";
    rejectPending(new Error(`gateway websocket closed (${code})${suffix}`));
  });
  ws.on("error", (err) => {
    rejectPending(err instanceof Error ? err : new Error(String(err)));
  });

  const close = () => {
    rejectPending(new Error("gateway websocket client closed"));
    ws.close();
  };

  return { ws, request, waitOpen, close };
}
