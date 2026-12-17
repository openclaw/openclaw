import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { rawDataToString } from "../../packages/gateway-client/src/websocket-data.ts";
import { createGatewayWsClient } from "../../scripts/lib/gateway-ws-client.js";

async function makeClient(handler?: (ws: WebSocket) => void, openTimeoutMs = 8000) {
  const server = createServer();
  const sockets = new Set<Duplex>();
  let wss: WebSocketServer | undefined;
  let client: ReturnType<typeof createGatewayWsClient> | null = null;
  let closing = false;
  onTestFinished(async () => {
    closing = true;
    client?.close();
    for (const peer of wss?.clients ?? []) {
      peer.terminate();
    }
    for (const socket of sockets) {
      socket.destroy();
    }
    if (wss) {
      await promisify(wss.close.bind(wss))();
    }
    await promisify(server.close.bind(server))();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    if (closing) {
      socket.destroy();
    }
  });
  if (handler) {
    wss = new WebSocketServer({ server });
    wss.on("connection", handler);
  } else {
    server.on("upgrade", () => {});
  }
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test websocket server did not get a TCP address");
  }
  client = createGatewayWsClient({
    url: `ws://127.0.0.1:${address.port}`,
    openTimeoutMs,
  });
  return client;
}

describe("createGatewayWsClient", () => {
  it.each([
    ["client closes", "gateway websocket client closed"],
    ["gateway closes", "gateway websocket closed (1011): boom"],
    ["socket errors", "socket exploded"],
  ])("rejects pending RPC requests when the %s", async (cause, error) => {
    const client = await makeClient((ws) => {
      if (cause === "gateway closes") {
        ws.on("message", () => ws.close(1011, "boom"));
      }
    });
    await client.waitOpen();
    const pending = client.request("health", {}, 1000);
    if (cause === "client closes") {
      client.close();
    } else if (cause === "socket errors") {
      client.ws.emit("error", new Error(error));
    }
    await expect(pending).rejects.toThrow(error);
  });

  it("rejects websocket closes before opening", async () => {
    const client = await makeClient(undefined, 1000);
    const opened = client.waitOpen();

    client.ws.emit("close", 1006, Buffer.from("bye"));

    await expect(opened).rejects.toThrow("closed before open (1006): bye");
  });

  it("terminates stalled websocket handshakes after the open timeout", async () => {
    const client = await makeClient(undefined, 5);
    await expect(client.waitOpen()).rejects.toThrow("ws open timeout");
    await vi.waitFor(() => expect(client.ws.readyState).toBe(WebSocket.CLOSED), {
      timeout: 1_000,
      interval: 10,
    });
  });
});

it.each(["recovered", "refused again", "non-retryable", "missing delay", "deadline", "write"])(
  "bounds retryable history reads without replaying writes: %s",
  async (outcome) => {
    const received: Array<{ id: string; method: string; params: unknown }> = [];
    const refusal = {
      code: "UNAVAILABLE",
      message: "session run changed while reading history; reload the conversation",
      retryable: outcome !== "non-retryable",
      ...(outcome !== "missing delay" ? { retryAfterMs: outcome === "deadline" ? 5000 : 250 } : {}),
    };
    const client = await makeClient((ws) => {
      ws.on("message", (raw) => {
        const frame = JSON.parse(rawDataToString(raw));
        received.push(frame);
        const ok = received.length > 1 && outcome !== "refused again";
        ws.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok,
            ...(ok ? { payload: { messages: [] } } : { error: refusal }),
          }),
        );
      });
    });
    await client.waitOpen();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const firstResponse = once(client.ws, "message");
      const method = outcome === "write" ? "chat.send" : "chat.history";
      const pending = client.request(method, { sessionKey: "synthetic" }, 1000);
      await firstResponse;
      if (outcome === "recovered" || outcome === "refused again") {
        await vi.advanceTimersByTimeAsync(249);
        expect(received).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(await pending).toMatchObject(
        outcome === "recovered"
          ? { ok: true, payload: { messages: [] } }
          : { ok: false, error: refusal },
      );
      expect(received).toHaveLength(outcome === "recovered" || outcome === "refused again" ? 2 : 1);
      if (received.length === 2) {
        expect(received[1]?.id).not.toBe(received[0]?.id);
        expect(received[1]?.params).toEqual(received[0]?.params);
        expect(log).toHaveBeenCalledTimes(1);
      } else {
        expect(log).not.toHaveBeenCalled();
      }
    } finally {
      log.mockRestore();
      vi.useRealTimers();
    }
  },
);

it.each(["ready", "stalled retry", "deadline", "other refusal", "not opted in"])(
  "bounds opt-in startup admission retries over the wire: %s",
  async (outcome) => {
    const requests = new EventEmitter();
    const received: unknown[] = [];
    const refusal = {
      code: "UNAVAILABLE",
      retryable: true,
      retryAfterMs: outcome === "deadline" ? 180_000 : 500,
      details: { reason: outcome === "other refusal" ? "draining" : "startup-sidecars" },
    };
    const client = await makeClient((ws) => {
      ws.on("message", (raw) => {
        const frame = JSON.parse(rawDataToString(raw));
        received.push(frame.params);
        requests.emit("request");
        if (received.length === 2 && outcome === "stalled retry") {
          return;
        }
        ws.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: received.length > 1,
            ...(received.length > 1 ? { payload: "created" } : { error: refusal }),
          }),
        );
      });
    });
    await client.waitOpen();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const firstResponse = once(client.ws, "message");
      const pending = client.request("sessions.create", { key: "synthetic" }, 180_000, {
        retryStartup: outcome !== "not opted in",
      });
      let settled = false;
      const result = pending
        .catch((error: unknown) => error)
        .finally(() => {
          settled = true;
        });
      await firstResponse;
      if (outcome === "other refusal" || outcome === "not opted in") {
        expect(await result).toMatchObject({ ok: false, error: refusal });
        expect(received).toHaveLength(1);
        expect(log).not.toHaveBeenCalled();
        return;
      }
      if (outcome === "ready" || outcome === "stalled retry") {
        await vi.advanceTimersByTimeAsync(499);
        expect(settled).toBe(false);
        expect(received).toHaveLength(1);
        const retried = once(requests, "request");
        await vi.advanceTimersByTimeAsync(1);
        await retried;
        expect(received).toEqual([{ key: "synthetic" }, { key: "synthetic" }]);
      }
      if (outcome === "ready") {
        expect(await result).toMatchObject({ ok: true, payload: "created" });
      } else {
        await vi.advanceTimersByTimeAsync(outcome === "deadline" ? 120_000 : 119_500);
        expect(await result).toBeInstanceOf(Error);
        expect(performance.now()).toBe(120_000);
        expect(received).toHaveLength(outcome === "deadline" ? 1 : 2);
      }
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("STARTUP RETRY sessions.create"));
    } finally {
      log.mockRestore();
      vi.useRealTimers();
    }
  },
);
