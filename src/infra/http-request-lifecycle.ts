import { channel } from "node:diagnostics_channel";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { clearTimeout, setTimeout } from "node:timers";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { createDeferredCore } from "../shared/deferred.js";

const REJECTION_CLOSE_TIMEOUT_MS = 1_000;
const responseFinishDiagnostics = channel("http.server.response.finish");

type Rejection = {
  request: IncomingMessage;
  phase: "selected" | "writing" | "written" | "closed";
  closed: Promise<void>;
  destroy: () => void;
};

type HttpConnection = {
  requests: Set<() => void>;
  detach: () => void;
  rejection?: Rejection;
};

const connections = new WeakMap<Duplex, HttpConnection>();
const rejectionWritten = new WeakMap<ServerResponse, () => void>();

export function observeHttpResponseCompletion(
  res: ServerResponse,
  finish: (statusCode: number | undefined, failed: boolean) => void,
) {
  const settle = (written: boolean) => {
    if (!rejectionWritten.delete(res)) {
      return;
    }
    res.off("finish", onWritten);
    res.off("close", onClose);
    finish(written || res.headersSent ? res.statusCode : undefined, !written);
  };
  const onWritten = () => settle(true);
  const onClose = () => settle(res.writableFinished);
  rejectionWritten.set(res, onWritten);
  res.once("finish", onWritten);
  res.once("close", onClose);
  return onClose;
}

export function createHttpRequestAbortSignal(req: IncomingMessage, res: ServerResponse) {
  const controller = new AbortController();
  let responseFinished = res.writableFinished;
  const abortIfRequestIncomplete = () => {
    if (!req.complete) {
      controller.abort();
    }
  };
  const abortIfResponseStillOpen = () => {
    if (!responseFinished) {
      controller.abort();
    }
  };
  const finishResponse = () => {
    const { socket } = req;
    responseFinished = socket != null && !socket.destroyed;
    abortIfResponseStillOpen();
  };
  res.prependOnceListener("finish", finishResponse);
  req.once("close", abortIfRequestIncomplete);
  res.once("close", abortIfResponseStillOpen);
  if ((req.destroyed && !req.complete) || (res.destroyed && !responseFinished)) {
    controller.abort();
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      res.off("finish", finishResponse);
      req.off("close", abortIfRequestIncomplete);
      res.off("close", abortIfResponseStillOpen);
    },
  };
}

function connectionFor(socket: Duplex): HttpConnection {
  const existing = connections.get(socket);
  if (existing) {
    return existing;
  }
  const requests = new Set<() => void>();
  const connection: HttpConnection = {
    requests,
    detach: () => {
      socket.off("resume", pauseQueuedInput);
      socket.off("close", onClose);
    },
  };
  connections.set(socket, connection);
  const pauseQueuedInput = () => {
    const phase = connection.rejection?.phase;
    if (
      requests.size > 1 ||
      phase === "selected" ||
      phase === "writing" ||
      connection.rejection?.request.complete
    ) {
      socket.pause();
    }
  };
  socket.on("resume", pauseQueuedInput);
  const onClose = () => {
    connection.detach();
    for (const resume of requests) {
      resume();
    }
  };
  socket.once("close", onClose);
  return connection;
}

export function isHttpConnectionClosing(socket: Duplex): boolean {
  return socket.destroyed || socket.writableEnded || Boolean(connections.get(socket)?.rejection);
}

export async function runHttpConnectionRequest(
  req: IncomingMessage,
  run: () => Promise<void>,
  response?: ServerResponse | "upgrade",
): Promise<void> {
  const socket = req.socket;
  if (isHttpConnectionClosing(socket)) {
    socket.pause();
    return;
  }
  const connection = connectionFor(socket);
  const queued = connection.requests.size > 0;
  const ready = createDeferredCore();
  connection.requests.add(ready.resolve);
  try {
    if (queued) {
      socket.pause();
      await ready.promise;
    }
    if (!isHttpConnectionClosing(socket)) {
      if (response === "upgrade") {
        connection.requests.delete(ready.resolve);
        connection.detach();
        connections.delete(socket);
        return await run();
      }
      await run();
      const res = response;
      if (res && !res.writableFinished && !res.destroyed && !socket.destroyed) {
        const responseDone = createDeferredCore();
        res.once("finish", responseDone.resolve);
        res.once("close", responseDone.resolve);
        socket.once("close", responseDone.resolve);
        await responseDone.promise;
        res.off("finish", responseDone.resolve);
        res.off("close", responseDone.resolve);
        socket.off("close", responseDone.resolve);
      }
    }
  } finally {
    if (connections.get(socket) === connection) {
      connection.requests.delete(ready.resolve);
      if (connection.requests.size <= 1 && !isHttpConnectionClosing(socket)) {
        socket.resume();
      }
      connection.requests.values().next().value?.();
    }
  }
}

export function clearHttpResponseRepresentationHeaders(res: ServerResponse): void {
  for (const header of [
    "Content-Encoding",
    "Content-Disposition",
    "Content-Range",
    "Content-Language",
    "Content-Location",
    "Content-Type",
    "ETag",
    "Last-Modified",
    "Transfer-Encoding",
    "Trailer",
  ]) {
    res.removeHeader(header);
  }
}

export function selectHttpRequestRejection(req: IncomingMessage): Rejection {
  const socket = req.socket;
  const connection = connectionFor(socket);
  if (connection.rejection) {
    return connection.rejection;
  }
  const completion = createDeferredCore();
  const rejection: Rejection = {
    request: req,
    phase: "selected",
    closed: completion.promise,
    destroy: () => socket.destroy(),
  };
  connection.rejection = rejection;
  for (const resume of connection.requests) {
    resume();
  }
  req.pause();
  socket.pause();
  const pauseCompletedRequest = () => {
    if (req.complete) {
      socket.pause();
    }
  };
  req.on("readable", pauseCompletedRequest);
  const timer = setTimeout(
    rejection.destroy,
    resolveTimeoutMs("infra.rejection-close", REJECTION_CLOSE_TIMEOUT_MS),
  );
  timer.unref();
  const detachRequestError = () => req.off("error", rejection.destroy);
  req.once("close", detachRequestError);
  const onClose = () => {
    rejection.phase = "closed";
    clearTimeout(timer);
    req.off("close", detachRequestError);
    req.off("readable", pauseCompletedRequest);
    socket.off("error", rejection.destroy);
    queueMicrotask(detachRequestError);
    completion.resolve();
  };
  req.on("error", rejection.destroy);
  socket.on("error", rejection.destroy);
  socket.once("close", onClose);
  if (socket.destroyed) {
    socket.off("close", onClose);
    onClose();
  }
  return rejection;
}

export async function sendHttpRequestRejection(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  body: string,
  contentType?: string,
): Promise<void> {
  const rejection = selectHttpRequestRejection(req);
  if (rejection.request !== req || rejection.phase !== "selected") {
    return await rejection.closed;
  }
  if (res.headersSent || res.destroyed || res.writableEnded) {
    rejection.destroy();
    return await rejection.closed;
  }
  const socket = req.socket;
  const onResponseClose = () => {
    if (!res.writableFinished) {
      rejection.destroy();
    }
  };
  res.on("error", rejection.destroy);
  res.once("close", onResponseClose);
  let stopWaitingForSocket: (() => void) | undefined;
  try {
    rejection.phase = "writing";
    res.statusCode = statusCode;
    clearHttpResponseRepresentationHeaders(res);
    res.setHeader("Connection", "close");
    res.setHeader("Content-Length", Buffer.byteLength(body));
    if (contentType) {
      res.setHeader("Content-Type", contentType);
    }
    const onWritten = (error?: Error | null) => {
      if (error) {
        rejection.destroy();
      } else if (rejection.phase === "writing") {
        rejection.phase = "written";
        rejectionWritten.get(res)?.();
        try {
          socket.end();
          socket.resume();
        } catch {
          rejection.destroy();
        }
      }
    };
    if (req.method === "HEAD") {
      const writeHeaders = () => {
        if (!res.socket || rejection.phase !== "writing") {
          return;
        }
        stopWaitingForSocket?.();
        try {
          res.flushHeaders();
          if (process.versions.bun) {
            res.write("", onWritten);
          } else {
            res.socket.write("", onWritten);
          }
        } catch {
          rejection.destroy();
        }
      };
      if (!res.socket) {
        if (process.versions.bun) {
          const onSocket = () => queueMicrotask(writeHeaders);
          res.once("socket", onSocket);
          stopWaitingForSocket = () => res.off("socket", onSocket);
        } else {
          const onFinish = (message: unknown) => {
            // SAFETY: Node documents this channel's payload as including the response's socket.
            if ((message as { socket: Duplex }).socket === socket) {
              queueMicrotask(writeHeaders);
            }
          };
          responseFinishDiagnostics.subscribe(onFinish);
          stopWaitingForSocket = () => responseFinishDiagnostics.unsubscribe(onFinish);
        }
      }
      writeHeaders();
    } else {
      res.write(body, onWritten);
    }
  } catch {
    rejection.destroy();
  }
  await rejection.closed;
  stopWaitingForSocket?.();
  res.off("error", rejection.destroy);
  res.off("close", onResponseClose);
}

export function waitForHttpRequestRejection(req: IncomingMessage): Promise<void> | undefined {
  return connections.get(req.socket)?.rejection?.closed;
}
