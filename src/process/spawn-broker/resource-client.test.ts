import { once } from "node:events";
import { Socket } from "node:net";
import { deserialize } from "node:v8";
import { MessageChannel } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachBrokerNativeResource } from "./resource-client.js";
import * as protocol from "./resource-protocol.js";

const boundary = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:net", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:net")>()),
  connect: boundary.connect,
}));

class AttachmentSocket extends Socket {
  readonly requests: protocol.BrokerResourceRequest[] = [];
  writeError: Error | undefined;
  readonly written = Promise.withResolvers<void>();

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ) {
    this.requests.push(deserialize(chunk.subarray(4)).value);
    callback(this.writeError);
    this.written.resolve();
  }
}

let now = 1_000;
const sockets: AttachmentSocket[] = [];
const clients: ReturnType<typeof attachBrokerNativeResource>[] = [];
const ports: MessageChannel[] = [];

beforeEach(() => {
  now = 1_000;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(protocol, "spawnBrokerStartupNowMs").mockImplementation(() => now);
  boundary.connect.mockImplementation(() => {
    const socket = new AttachmentSocket();
    sockets.push(socket);
    return socket;
  });
});

afterEach(async () => {
  for (const client of clients.splice(0)) {
    client.dispose();
  }
  await Promise.all(
    sockets.splice(0).map(async (socket) => {
      if (socket.closed) {
        return;
      }
      const closed = once(socket, "close");
      socket.destroy();
      await closed;
    }),
  );
  for (const { port1, port2 } of ports.splice(0)) {
    port1.close();
    port2.close();
  }
  boundary.connect.mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function connection(index: number) {
  const socket = sockets[index];
  if (!socket) {
    throw new Error(`Missing attachment connection ${index}`);
  }
  return socket;
}

function attach(startupDeadline: number | undefined = 61_000) {
  const channel = new MessageChannel();
  ports.push(channel);
  const attachment: protocol.BrokerResourceAttachment = {
    endpoint: "synthetic-endpoint",
    secret: "synthetic-secret",
    generation: 1,
    id: 7,
    moduleUrl: "data:text/javascript,export function createNativeWorkerResource() {}",
    ownerPort: false,
    startupDeadline,
  };
  const fail = vi.fn();
  const client = attachBrokerNativeResource(attachment, channel.port1, vi.fn(), fail);
  clients.push(client);
  return { client, attachment, fail };
}

it("sends a normal attachment once", async () => {
  const { client, attachment, fail } = attach();
  connection(0).emit("connect");
  await connection(0).written.promise;
  expect(client.dispatched).toBe(true);
  expect(connection(0).requests).toEqual([{ type: "resource-attach", attachment }]);
  expect(fail).not.toHaveBeenCalled();
});

it("closes an expired unsent connection before replacing it with the same claim", async () => {
  const { client, attachment, fail } = attach();
  const expired = connection(0);
  const closed = once(expired, "close");
  now += protocol.SPAWN_BROKER_STARTUP_TIMEOUT_MS;
  expired.emit("connect");
  expect(client.dispatched).toBe(false);
  expect(expired.requests).toEqual([]);
  expect(boundary.connect).toHaveBeenCalledTimes(1);
  await closed;
  expect(boundary.connect).toHaveBeenCalledTimes(2);
  expect(expired.closed).toBe(true);
  connection(1).emit("connect");
  await connection(1).written.promise;
  expect(connection(1).requests).toEqual([{ type: "resource-attach", attachment }]);
  expect(client.dispatched).toBe(true);
  expect(fail).not.toHaveBeenCalled();
});

it("does not replace a second expired unsent connection", async () => {
  const { client, fail } = attach();
  let closed = once(connection(0), "close");
  now += protocol.SPAWN_BROKER_STARTUP_TIMEOUT_MS;
  connection(0).emit("connect");
  await closed;
  closed = once(connection(1), "close");
  now += protocol.SPAWN_BROKER_STARTUP_TIMEOUT_MS;
  connection(1).emit("connect");
  await closed;
  expect(sockets.flatMap((socket) => socket.requests)).toEqual([]);
  expect(client.dispatched).toBe(false);
  expect(boundary.connect).toHaveBeenCalledTimes(2);
  expect(fail).toHaveBeenCalledOnce();
  await expect(client.close()).rejects.toThrow("attach window expired");
});

it.each(["before-connect", "awaiting-close"] as const)(
  "does not dispatch or reconnect after disposal %s",
  async (stage) => {
    const { client, fail } = attach();
    const socket = connection(0);
    const closed = once(socket, "close");
    if (stage === "awaiting-close") {
      now += protocol.SPAWN_BROKER_STARTUP_TIMEOUT_MS;
      socket.emit("connect");
    }
    client.dispose();
    if (stage === "before-connect") {
      socket.emit("connect");
    }
    await closed;
    await vi.advanceTimersByTimeAsync(10);
    expect(boundary.connect).toHaveBeenCalledTimes(1);
    expect(socket.requests).toEqual([]);
    expect(client.dispatched).toBe(false);
    expect(fail).not.toHaveBeenCalled();
  },
);

it.each(["initial", "replacement"] as const)(
  "keeps the absolute startup deadline at the %s connect event",
  async (stage) => {
    const { client, fail } = attach();
    if (stage === "replacement") {
      const closed = once(connection(0), "close");
      now += protocol.SPAWN_BROKER_STARTUP_TIMEOUT_MS;
      connection(0).emit("connect");
      await closed;
    }
    const count = sockets.length;
    now = 61_000;
    const socket = connection(sockets.length - 1);
    const closed = once(socket, "close");
    socket.emit("connect");
    await closed;
    expect(boundary.connect).toHaveBeenCalledTimes(count);
    expect(sockets.flatMap((candidate) => candidate.requests)).toEqual([]);
    expect(client.dispatched).toBe(false);
    expect(fail).toHaveBeenCalledOnce();
    await expect(client.close()).rejects.toThrow("readiness deadline exceeded");
  },
);

it("does not reset the startup timer while replacing an unsent socket", async () => {
  const { client, fail } = attach();
  const closed = once(connection(0), "close");
  now += protocol.SPAWN_BROKER_STARTUP_TIMEOUT_MS;
  await vi.advanceTimersByTimeAsync(protocol.SPAWN_BROKER_STARTUP_TIMEOUT_MS);
  connection(0).emit("connect");
  await closed;
  now = 61_000;
  await vi.advanceTimersByTimeAsync(45_000);
  expect(boundary.connect).toHaveBeenCalledTimes(2);
  expect(sockets.flatMap((socket) => socket.requests)).toEqual([]);
  expect(client.dispatched).toBe(false);
  expect(fail).toHaveBeenCalledOnce();
  await expect(client.close()).rejects.toThrow("readiness deadline exceeded");
});

it.each(["peer-close", "ambiguous-write"] as const)(
  "does not retry or hide cleanup failure after %s",
  async (stage) => {
    const { client, fail } = attach();
    const socket = connection(0);
    const closed = new Promise<void>((resolve) => {
      socket.once("close", resolve);
    });
    if (stage === "ambiguous-write") {
      socket.writeError = new Error("write EPIPE");
    }
    socket.emit("connect");
    await socket.written.promise;
    if (stage === "peer-close") {
      socket.destroy();
    }
    await closed;
    await vi.advanceTimersByTimeAsync(10);
    expect(client.dispatched).toBe(true);
    expect(socket.requests).toHaveLength(1);
    expect(boundary.connect).toHaveBeenCalledTimes(1);
    expect(fail).toHaveBeenCalledOnce();
    await expect(client.close()).rejects.toThrow(
      stage === "ambiguous-write" ? "write EPIPE" : "attachment lost",
    );
  },
);
