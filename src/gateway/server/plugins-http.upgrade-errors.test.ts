import { createServer } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { reserveTestPortListener } from "../../test-utils/port-claims.js";
import { createGatewayTestRegistry } from "./__tests__/test-utils.js";
import { createGatewayPluginUpgradeHandler } from "./plugins-http.js";

const ROUTE_PATH = "/hook";
const SWITCHING_PROTOCOLS = [
  "HTTP/1.1 101 Switching Protocols",
  "Upgrade: websocket",
  "Connection: Upgrade",
  "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
  "",
  "",
].join("\r\n");
const SERVICE_UNAVAILABLE = "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n";

type UpgradeResult = {
  handled: boolean;
  response: string;
  endCallCount: number;
};

async function exchangeUpgrade(
  runPluginUpgrade: (socket: Socket) => boolean | Promise<boolean>,
  readUntil: "headers" | "close",
  onTestFinished: (cleanup: () => Promise<void>) => void,
): Promise<UpgradeResult> {
  const registry = createGatewayTestRegistry({
    httpRoutes: [
      {
        pluginId: "upgrade-test",
        source: "upgrade-test",
        path: ROUTE_PATH,
        auth: "plugin",
        match: "exact",
        handler: () => false,
        handleUpgrade: (_req, socket) => {
          if (!(socket instanceof Socket)) {
            throw new TypeError("Expected a TCP socket for the plugin upgrade");
          }
          return runPluginUpgrade(socket);
        },
      },
    ],
  });
  const log = createSubsystemLogger("test/plugins-http-upgrade-errors");
  const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
  const upgrade = createGatewayPluginUpgradeHandler({ registry, log });
  const host = "127.0.0.1";
  const client = new Socket();
  let connection: Socket | undefined;
  const reservation = reserveTestPortListener({
    offsets: [0],
    host,
    createListener: () => {
      const server = createServer();
      server.once("connection", (socket) => {
        connection = socket;
      });
      return server;
    },
  });

  let restoreEndSpy: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  function close() {
    closing ??= (async () => {
      // A failed reservation rolls back its listener and claim before rejecting.
      const reserved = await reservation.catch(() => undefined);
      client.destroy();
      connection?.destroy();
      restoreEndSpy?.();
      warn.mockRestore();
      if (reserved) {
        try {
          await reserved.releaseListener();
        } finally {
          await reserved.claim.release();
        }
      }
    })();
    return closing;
  }

  onTestFinished(close);
  try {
    const { listener: server, claim } = await reservation;

    const dispatched = new Promise<{ handled: boolean; endCalls: unknown[] }>((resolve, reject) => {
      server.once("upgrade", (req, socket, head) => {
        const end = vi.spyOn(socket, "end");
        restoreEndSpy = () => end.mockRestore();
        void upgrade(req, socket, head).then(
          (handled) => resolve({ handled, endCalls: end.mock.calls }),
          reject,
        );
      });
    });
    const received = new Promise<string>((resolve, reject) => {
      let response = "";
      client.setEncoding("utf8");
      const onClose = () => resolve(response);
      const onData = (chunk: string) => {
        response += chunk;
        if (readUntil === "headers" && response.includes("\r\n\r\n")) {
          client.off("data", onData);
          client.off("close", onClose);
          resolve(response);
        }
      };
      client.on("data", onData);
      client.once("close", onClose);
      client.on("error", (error: NodeJS.ErrnoException) => {
        // A destroyed peer may reset the connection. Use the bytes received by close.
        if (error.code !== "ECONNRESET") {
          reject(error);
        }
      });
    });
    const request = [
      `GET ${ROUTE_PATH} HTTP/1.1`,
      `Host: ${host}:${claim.port}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Version: 13",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      "",
      "",
    ].join("\r\n");
    client.connect(claim.port, host, () => {
      client.write(request);
    });

    const [{ handled, endCalls }, response] = await Promise.all([dispatched, received]);
    return { handled, response, endCallCount: endCalls.length };
  } finally {
    await close();
  }
}

describe("plugin HTTP upgrade errors over TCP", () => {
  it("sends HTTP 503 when a plugin throws before writing", async ({ onTestFinished }) => {
    let writesAtThrow: { bytesWritten: number; writableLength: number } | undefined;
    const { handled, response } = await exchangeUpgrade(
      (socket) => {
        writesAtThrow = {
          bytesWritten: socket.bytesWritten,
          writableLength: socket.writableLength,
        };
        throw new Error("synthetic-upgrade-secret-boom");
      },
      "close",
      onTestFinished,
    );

    // Check the captured state outside the callback because the dispatcher catches plugin errors.
    expect(writesAtThrow).toStrictEqual({ bytesWritten: 0, writableLength: 0 });
    expect(handled).toBe(true);
    expect(response, `upgrade response ${JSON.stringify(response)}`).toBe(SERVICE_UNAVAILABLE);
    expect(response).not.toContain("synthetic-upgrade-secret-boom");
  });

  it("closes without appending HTTP 503 after a corked write", async ({ onTestFinished }) => {
    let queuedAtThrow = 0;
    const { handled, response, endCallCount } = await exchangeUpgrade(
      (socket) => {
        socket.cork();
        socket.write(SWITCHING_PROTOCOLS);
        queuedAtThrow = socket.writableLength;
        throw new Error("synthetic-upgrade-corked-write");
      },
      "close",
      onTestFinished,
    );

    expect(queuedAtThrow).toBeGreaterThan(0);
    expect(handled).toBe(true);
    expect(response).not.toContain("HTTP/1.1 503");
    expect(endCallCount).toBe(0);
  });

  it("keeps the complete HTTP 101 after a flushed write", async ({ onTestFinished }) => {
    let bytesWrittenAtThrow = 0;
    const { handled, response } = await exchangeUpgrade(
      async (socket) => {
        await new Promise<void>((resolve, reject) => {
          socket.write(SWITCHING_PROTOCOLS, (error) => {
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          });
        });
        bytesWrittenAtThrow = socket.bytesWritten;
        throw new Error("synthetic-upgrade-flushed-write");
      },
      "close",
      onTestFinished,
    );

    expect(bytesWrittenAtThrow).toBeGreaterThan(0);
    expect(handled).toBe(true);
    expect(response).toBe(SWITCHING_PROTOCOLS);
    expect(response).not.toContain("HTTP/1.1 503");
  });

  it("writes nothing after the plugin destroys the socket", async ({ onTestFinished }) => {
    let destroyedAtThrow = false;
    const { handled, response, endCallCount } = await exchangeUpgrade(
      (socket) => {
        socket.destroy();
        destroyedAtThrow = socket.destroyed;
        throw new Error("synthetic-upgrade-destroyed-socket");
      },
      "close",
      onTestFinished,
    );

    expect(destroyedAtThrow).toBe(true);
    expect(handled).toBe(true);
    expect(endCallCount).toBe(0);
    expect(response).toBe("");
  });

  it("sends HTTP 101 when the plugin handles the upgrade", async ({ onTestFinished }) => {
    const { handled, response } = await exchangeUpgrade(
      (socket) => {
        socket.write(SWITCHING_PROTOCOLS);
        return true;
      },
      "headers",
      onTestFinished,
    );

    expect(handled).toBe(true);
    expect(response).toBe(SWITCHING_PROTOCOLS);
  });
});
