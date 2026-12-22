import type { EventEmitter } from "node:events";
import { GatewayOpcodes } from "discord-api-types/v10";
import { afterEach, expect, it, vi } from "vitest";
import { Client } from "../internal/client.js";
import { sharedGatewayIdentifyLimiter } from "../internal/gateway-identify-limiter.js";
import type { GatewayPlugin } from "../internal/gateway.js";
import * as metadata from "./gateway-metadata.js";
import { createDiscordGatewayPlugin } from "./gateway-plugin.js";

const { sockets } = vi.hoisted(() => ({
  sockets: [] as Array<EventEmitter & { send: ReturnType<typeof vi.fn> }>,
}));

vi.mock("openclaw/plugin-sdk/websocket-runtime", async (importOriginal) => {
  const { EventEmitter } = await import("node:events");
  class Socket extends EventEmitter {
    readyState = 1;
    send = vi.fn();
    close = vi.fn();
    constructor() {
      super();
      sockets.push(this);
    }
  }
  return {
    ...(await importOriginal<typeof import("openclaw/plugin-sdk/websocket-runtime")>()),
    WebSocket: Socket,
  };
});

let gateway: GatewayPlugin | undefined;

afterEach(() => {
  gateway?.disconnect();
  gateway = undefined;
  sockets.length = 0;
  sharedGatewayIdentifyLimiter.reset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("keeps a healthy monitor connected when Discord requests a heartbeat just before the next tick", async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.spyOn(metadata, "fetchDiscordGatewayInfoWithTimeout").mockResolvedValue({
    url: "wss://gateway.discord.gg",
    shards: 1,
    session_start_limit: { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 },
  });
  const client = new Client({ clientId: "123456789012345678", token: "synthetic" }, {});
  gateway = createDiscordGatewayPlugin({
    discordConfig: {},
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
  });
  const errors = vi.fn();
  gateway.emitter.on("error", errors);
  await gateway.registerClient(client);
  const socket = sockets.at(-1);
  expect(socket).toBeDefined();
  if (!socket) {
    throw new Error("Missing monitor socket");
  }
  const receive = (op: GatewayOpcodes) => socket.emit("message", JSON.stringify({ op, d: null }));
  socket.emit("open");
  socket.emit(
    "message",
    JSON.stringify({ op: GatewayOpcodes.Hello, d: { heartbeat_interval: 45_000 } }),
  );
  socket.emit(
    "message",
    JSON.stringify({
      op: GatewayOpcodes.Dispatch,
      t: "READY",
      s: 1,
      d: {
        user: { id: "123456789012345678" },
        session_id: "synthetic-session",
        resume_gateway_url: "wss://gateway.discord.gg",
        guilds: [],
      },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  receive(GatewayOpcodes.HeartbeatAck);
  await vi.advanceTimersByTimeAsync(44_999);
  receive(GatewayOpcodes.Heartbeat);
  await vi.advanceTimersByTimeAsync(1);
  receive(GatewayOpcodes.HeartbeatAck);
  await vi.advanceTimersByTimeAsync(45_000);

  expect(errors).not.toHaveBeenCalled();
  expect(gateway.isConnected).toBe(true);
  expect(socket.send.mock.calls.filter(([raw]) => JSON.parse(String(raw)).op === 1)).toHaveLength(
    4,
  );
});
