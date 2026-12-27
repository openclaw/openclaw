import { once } from "node:events";
import { createServer, request, type ClientRequest, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { buffer } from "node:stream/consumers";
import { describe, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import {
  markWebSocketUpgradeAccepted,
  observeWebSocketUpgrade,
  rejectWebSocketUpgrade,
  type WebSocketUpgradeRejection,
} from "../shared/websocket-upgrade-reject.js";

describe("rejectWebSocketUpgrade", () => {
  it.each(
    (
      [
        [400, "Bad Request"],
        [401, "Unauthorized"],
        [403, "Forbidden"],
        [404, "Not Found"],
        [426, "Upgrade Required"],
        [429, "Too Many Requests"],
        [502, "Bad Gateway"],
        [503, "Service Unavailable"],
        [504, "Gateway Timeout"],
      ] as const
    ).flatMap(([status, reason]) =>
      [undefined, "", "é🦊\r\n"].flatMap((text) =>
        [false, true].map((retry) => ({ status, reason, text, retry })),
      ),
    ),
  )(
    "parses HTTP $status with body=$text and retry=$retry",
    async ({ status, reason, text, retry }) => {
      const server = createServer();
      const sockets = new Set<Socket>();
      server.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });
      server.on("upgrade", (_req, socket) => {
        rejectWebSocketUpgrade(socket, {
          status,
          body: text === undefined ? undefined : { contentType: "text/plain; charset=utf-8", text },
          headers: retry ? { "Retry-After": "7" } : undefined,
        });
      });
      let req: ClientRequest | undefined;
      try {
        const client = request(await listenLoopback(server), {
          agent: false,
          headers: { Connection: "Upgrade", Upgrade: "websocket" },
        });
        req = client;
        const response = new Promise<IncomingMessage>((resolve, reject) => {
          client.once("response", resolve);
          client.once("error", reject);
          client.once("upgrade", (_res, socket) => {
            socket.destroy();
            reject(new Error("expected an HTTP rejection, not a WebSocket upgrade"));
          });
        });
        client.end();
        const res = await response;
        const body = await buffer(res);
        const expectedBytes = text
          ? Buffer.from([0xc3, 0xa9, 0xf0, 0x9f, 0xa6, 0x8a, 0x0d, 0x0a])
          : Buffer.alloc(0);
        expect(res.httpVersion).toBe("1.1");
        expect(res.statusCode).toBe(status);
        expect(res.statusMessage).toBe(reason);
        expect(res.complete).toBe(true);
        expect(body).toEqual(expectedBytes);
        expect(res.headers).toEqual({
          connection: "close",
          ...(text === undefined
            ? {}
            : { "content-type": "text/plain; charset=utf-8", "content-length": text ? "8" : "0" }),
          ...(retry ? { "retry-after": "7" } : {}),
        });
      } finally {
        req?.destroy();
        for (const socket of sockets) {
          socket.destroy();
        }
        if (server.listening) {
          await closeHttpServer(server);
        }
      }
    },
  );

  it.each([0, 128])(
    "waits for deferred acceptance after the route writes %i bytes",
    async (bytes) => {
      const socket = Object.assign(new Duplex({ read() {} }), { bytesWritten: 0 });
      const finish = vi.fn();
      const complete = observeWebSocketUpgrade(socket, finish);
      const closed = once(socket, "close");
      try {
        socket.bytesWritten += bytes;
        complete();
        expect(finish).not.toHaveBeenCalled();
        markWebSocketUpgradeAccepted(socket);
        expect(finish.mock.calls).toEqual([[101, false]]);
      } finally {
        socket.destroy();
        await closed;
      }
      expect(finish).toHaveBeenCalledOnce();
    },
  );

  it("flushes a custom reason and headers before destroying the socket", async () => {
    let response = "";
    let flush = () => {};
    const socket = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, callback) {
        response += chunk.toString();
        flush = callback;
      },
    });
    const closed = once(socket, "close");
    const rejection: WebSocketUpgradeRejection = {
      status: 426,
      reason: "WebSocket Required",
      headers: { Upgrade: "websocket", "Retry-After": "1" },
    };
    const finish = vi.fn();
    const complete = observeWebSocketUpgrade(socket, finish);
    rejectWebSocketUpgrade(socket, rejection);
    complete();
    expect(finish).not.toHaveBeenCalled();
    expect(response).toBe(
      "HTTP/1.1 426 WebSocket Required\r\nConnection: close\r\n" +
        "Upgrade: websocket\r\nRetry-After: 1\r\n\r\n",
    );
    expect(socket.destroyed).toBe(false);
    flush();
    await closed;
    expect(finish.mock.calls).toEqual([[426, false]]);
    expect(socket.destroyed).toBe(true);
  });

  it("does not report delivery when a rejection fails to flush", async () => {
    const socket = new Duplex({
      read() {},
      write(_chunk, _encoding, callback) {
        callback(new Error("interrupted"));
      },
    });
    const finish = vi.fn();
    const complete = observeWebSocketUpgrade(socket, finish);
    const closed = new Promise<void>((resolve) => {
      socket.once("close", resolve);
    });
    socket.once("error", () => socket.destroy());
    rejectWebSocketUpgrade(socket, { status: 401 });
    complete();
    await closed;
    expect(finish.mock.calls).toEqual([[undefined, true]]);
  });

  it("destroys the socket when writing throws", () => {
    const socket = new Duplex({ read() {} });
    vi.spyOn(socket, "end").mockImplementation(() => {
      throw new Error("write failed");
    });
    expect(() => rejectWebSocketUpgrade(socket, { status: 401 })).toThrow("write failed");
    expect(socket.destroyed).toBe(true);
  });
});
