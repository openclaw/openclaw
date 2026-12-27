import { STATUS_CODES } from "node:http";
import type { Duplex } from "node:stream";

export type WebSocketUpgradeRejection = {
  status: 400 | 401 | 403 | 404 | 426 | 429 | 502 | 503 | 504;
  reason?: string;
  body?: { contentType: string; text: string };
  headers?: Record<string, string>;
};

type UpgradeObserver = {
  rejection?: number;
  finish: (status: number | undefined, failed: boolean) => void;
};
const upgrades = new WeakMap<Pick<Duplex, "end" | "destroy">, UpgradeObserver>();

export function observeWebSocketUpgrade(
  socket: Duplex & { readonly bytesWritten?: number },
  finish: UpgradeObserver["finish"],
) {
  const before = socket.bytesWritten;
  const observer: UpgradeObserver = {
    finish(status, failed) {
      if (upgrades.delete(socket)) {
        socket.off("finish", onFinish);
        socket.off("close", onClose);
        finish(status, failed);
      }
    },
  };
  const onFinish = () =>
    observer.finish(observer.rejection, !observer.rejection && socket.bytesWritten === before);
  const onClose = () => observer.finish(undefined, true);
  upgrades.set(socket, observer);
  socket.once("finish", onFinish);
  socket.once("close", onClose);
  return () => {
    if (socket.destroyed && !socket.writableEnded) {
      onClose();
    }
  };
}

export function markWebSocketUpgradeAccepted(socket: Duplex) {
  upgrades.get(socket)?.finish(101, false);
}

export function finishUnreportedWebSocketUpgrade(socket: Duplex) {
  const observer = upgrades.get(socket);
  if (observer && !observer.rejection && !socket.writableEnded) {
    observer.finish(undefined, socket.destroyed);
  }
}

export function rejectWebSocketUpgrade(
  socket: Pick<Duplex, "end" | "destroy">,
  params: WebSocketUpgradeRejection,
): void {
  const response = [
    `HTTP/1.1 ${params.status} ${params.reason ?? STATUS_CODES[params.status]}`,
    "Connection: close",
    ...(params.body
      ? [
          `Content-Type: ${params.body.contentType}`,
          `Content-Length: ${Buffer.byteLength(params.body.text, "utf8")}`,
        ]
      : []),
    ...Object.entries(params.headers ?? {}).map(([name, value]) => `${name}: ${value}`),
    "",
    params.body?.text ?? "",
  ].join("\r\n");
  const observer = upgrades.get(socket);
  if (observer) {
    observer.rejection = params.status;
  }
  try {
    socket.end(response, () => socket.destroy());
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
