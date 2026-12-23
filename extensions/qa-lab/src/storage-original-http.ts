import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Readable } from "node:stream";
import type { StorageReplyHold } from "./storage-reply-hold.js";

export type ServerPost = {
  invocation: string;
  epoch: string;
  cursor: number;
  m: string;
  activationDigest: string;
  acceptedAt: number;
  family: number;
  local: number;
  remote: number;
  firstAt: number;
  lastAt: number;
  status: number;
  n: number;
  hash: string;
};
export type GatewayPostCapture = {
  invocation: string;
  nonce: string;
  port: number;
  attach: (pid: number, pipe: Readable) => void;
  lost: () => void;
};
export type OnServerPost = (r: ServerPost | undefined, acceptance?: object) => void;
const safely = (fn: () => void) => {
  try {
    fn();
  } catch {
    /* Cannot change an HTTP outcome for evidence. */
  }
};

export function beginServerPost(
  req: IncomingMessage,
  res: ServerResponse,
  onRecord?: OnServerPost,
) {
  if (!onRecord) return;
  try {
    const s = req.socket,
      local = s.localPort,
      remote = s.remotePort;
    if (
      !local ||
      !remote ||
      s !== res.socket ||
      s.destroyed ||
      !req.complete ||
      req.aborted ||
      req.method !== "POST" ||
      req.httpVersion !== "1.1" ||
      req.headers.connection?.toLowerCase() !== "close" ||
      s.localAddress !== s.remoteAddress ||
      !["127.0.0.1", "::1"].includes(s.localAddress ?? "")
    ) {
      safely(() => onRecord(undefined));
      return;
    }
    const firstAt = performance.now(),
      family = s.localAddress === "::1" ? 6 : 4;
    const invalidate = () => safely(() => onRecord(undefined));
    return {
      invalidate,
      // Called on the existing released branch, never used to decide or extend a hold.
      write(message: { id: string }, hold: StorageReplyHold, cursor: number) {
        const payload = JSON.stringify({ message });
        const n = Buffer.byteLength(payload);
        // Identical wire framing to sendLengthFramedJson. Hash exactly the string passed to end, once.
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-length": n,
        });
        safely(() => {
          const lastAt = performance.now();
          const live =
            res.socket === s &&
            !s.destroyed &&
            !req.aborted &&
            s.localPort === local &&
            s.remotePort === remote;
          const { acceptance: a, decision: d } = hold.controller.observation();
          res.once("finish", () =>
            safely(() => {
              if (
                !live ||
                !res.writableFinished ||
                !a ||
                d?.kind !== "released" ||
                a.cursor !== cursor ||
                a.messageId !== message.id ||
                !/^[a-f0-9-]{36}$/.test(a.messageId) ||
                !Number.isSafeInteger(a.cursor) ||
                a.cursor < 1
              )
                return onRecord(undefined);
              onRecord(
                {
                  invocation: a.invocationId,
                  epoch: a.epoch,
                  cursor: a.cursor,
                  m: a.messageId,
                  activationDigest: createHash("sha256").update(d.activationRef).digest("hex"),
                  acceptedAt: a.observedAtMs,
                  family,
                  local,
                  remote,
                  firstAt,
                  lastAt,
                  n,
                  status: res.statusCode,
                  hash: createHash("sha256").update(payload, "utf8").digest("hex"),
                },
                a,
              );
            }),
          );
          res.once("close", () => {
            if (!res.writableFinished) invalidate();
          });
        });
        res.end(payload);
      },
    };
  } catch {
    safely(() => onRecord(undefined));
    return;
  }
}
