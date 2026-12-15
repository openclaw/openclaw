import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { WebSocket, type RawData } from "ws";
import { runQaGatewayFixture } from "./qa-gateway-cleanup.js";

export async function closeGatewayTestWebSocket(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      ws.off("error", onError);
      ws.off("close", onClose);
    };
    const onError = () => {};
    const onClose = () => {
      cleanup();
      resolve();
    };
    ws.on("error", onError);
    ws.once("close", onClose);
    try {
      ws.terminate();
    } catch (error) {
      cleanup();
      reject(toErrorObject(error, "Gateway WebSocket termination failed"));
    }
  });
}

export async function acquireGatewayTestWebSocket(
  ws: WebSocket,
  timeoutMs: number,
  authenticate?: (ws: WebSocket) => Promise<unknown>,
): Promise<WebSocket> {
  let cleanup = () => {};
  let failure: Error | undefined;
  const throwIfAcquisitionFailed = () => {
    if (failure) {
      throw failure;
    }
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        clearTimeout(timer);
        resolve();
      };
      const onError = (error: Error) => {
        failure ??= error;
        reject(error);
      };
      const onClose = (code: number, reason: Buffer) =>
        onError(
          new Error(`gateway websocket closed during acquisition (${code}: ${reason.toString()})`),
        );
      const timer = setTimeout(() => onError(new Error("timeout waiting for ws open")), timeoutMs);
      cleanup = () => {
        clearTimeout(timer);
        ws.off("open", onOpen);
        ws.off("error", onError);
        ws.off("close", onClose);
      };
      ws.once("open", onOpen);
      ws.on("error", onError);
      ws.once("close", onClose);
    });
    throwIfAcquisitionFailed();
    if (authenticate) {
      await authenticate(ws);
    }
    throwIfAcquisitionFailed();
    return ws;
  } catch (error) {
    await runQaGatewayFixture(
      async () => {
        throw failure ?? error;
      },
      () => closeGatewayTestWebSocket(ws),
    );
    throw error;
  } finally {
    cleanup();
  }
}

export type GatewayTestMessage = {
  type?: string;
  id?: string;
  ok?: boolean;
  event?: string;
  payload?: Record<string, unknown> | null;
  seq?: number;
  stateVersion?: Record<string, unknown>;
  [key: string]: unknown;
};

export function onceMessage<T extends GatewayTestMessage = GatewayTestMessage>(
  ws: WebSocket,
  filter: (obj: T) => boolean,
  timeout: number | AbortSignal = 10_000,
): Promise<T> {
  const timeoutError = new Error("timeout");
  return new Promise<T>((resolve, reject) => {
    const signal = typeof timeout === "number" ? undefined : timeout;
    signal?.throwIfAborted();
    function onTimeout() {
      cleanup();
      reject(signal?.reason instanceof Error ? signal.reason : timeoutError);
    }
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onTimeout);
      ws.off("message", handler);
      ws.off("close", closeHandler);
    }
    function closeHandler(code: number, reason: Buffer) {
      cleanup();
      reject(new Error(`closed ${code}: ${reason.toString()}`));
    }
    function handler(data: RawData) {
      const obj = JSON.parse(rawDataToString(data)) as T;
      if (filter(obj)) {
        cleanup();
        resolve(obj);
      }
    }
    const timer = typeof timeout === "number" ? setTimeout(onTimeout, timeout).unref() : undefined;
    signal?.addEventListener("abort", onTimeout, { once: true });
    ws.on("message", handler);
    ws.once("close", closeHandler);
  });
}
