import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, expectTypeOf, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { GatewayProtocolRequestOptions } from "./browser.js";
import type { GatewayClientRequestOptions } from "./index.js";
import type { GatewayProtocolSocketHandlers } from "./protocol-client.js";
import {
  createProtocolClient,
  lastFrame,
  startProtocolHarness,
  receive,
  respond,
  challenge as receiveConnectChallenge,
  stopProtocolClients,
  type Connection,
} from "./protocol-client.test-support.js";
import { getGatewaySessionMessageSubscriptionCoordinator } from "./session-subscriptions.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  stopProtocolClients();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function receiveHello(connection: Connection): void {
  const frame = connection.frames[0];
  assert(frame);
  respond(connection, frame.id, { type: "hello-ok" });
}

it("queues opening and signing requests until hello publishes, with connect first", async () => {
  const plan = createDeferred<Record<string, never>>();
  let open = false;
  let handlers: GatewayProtocolSocketHandlers | undefined;
  const send = vi.fn<(data: string) => void>();
  const delivery: string[] = [];
  let fromHello: Promise<unknown> | undefined;
  let fromSent: Promise<unknown> | undefined;
  const client = createProtocolClient({
    createSocket: (nextHandlers) => {
      handlers = nextHandlers;
      return { isOpen: () => open, send, close: vi.fn() };
    },
    buildConnectPlan: () => plan.promise,
    onHello: () => {
      delivery.push("hello");
      fromHello = client
        .request("third", {}, { onSent: () => delivery.push("third") })
        .catch((error: unknown) => error);
    },
  });
  client.start();
  const first = client
    .request(
      "first",
      {},
      {
        onSent: () => {
          delivery.push("first");
          fromSent = client
            .request("fourth", {}, { onSent: () => delivery.push("fourth") })
            .catch((error: unknown) => error);
        },
      },
    )
    .catch((error: unknown) => error);
  expect(send).not.toHaveBeenCalled();
  assert(handlers);
  const connection = { handlers };
  open = true;
  handlers.open();
  receive(connection, { type: "event", event: "connect.challenge", payload: { nonce: "test" } });
  const second = client
    .request("second", {}, { onSent: () => delivery.push("second") })
    .catch((error: unknown) => error);
  expect(send).not.toHaveBeenCalled();
  plan.resolve({});
  await vi.advanceTimersByTimeAsync(0);
  const frames = () =>
    send.mock.calls.map(([data]) => JSON.parse(data) as { id: string; method: string });
  expect(frames().map((frame) => frame.method)).toEqual(["connect"]);
  const connect = frames()[0];
  assert(connect);
  receive(connection, {
    type: "res",
    id: connect.id,
    ok: true,
    payload: { type: "hello-ok" },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(delivery).toEqual(["hello", "first", "second", "third", "fourth"]);
  expect(frames().map((frame) => frame.method)).toEqual([
    "connect",
    "first",
    "second",
    "third",
    "fourth",
  ]);
  for (const frame of frames().slice(1)) {
    receive(connection, { type: "res", id: frame.id, ok: true, payload: frame.method });
  }
  await expect(Promise.all([first, second, fromHello, fromSent])).resolves.toEqual([
    "first",
    "second",
    "third",
    "fourth",
  ]);
  expect(client.hasPendingRequests).toBe(false);
});
it("pipelines only the first cursor subscription on each advertising socket", async () => {
  const { client, connections } = startProtocolHarness();
  const method = "sessions.messages.subscribe";
  for (const [index, supported] of [true, false, true].entries()) {
    const connection = connections[index];
    assert(connection);
    receiveConnectChallenge(connection, {
      nonce: "challenge",
      capabilities: supported ? ["chat-cursor-subscribe-pipeline-v1"] : [],
    });
    const order: string[] = [];
    const send = (label: string, name: string, cursor: unknown) =>
      client.request(
        name,
        { key: "main", initialHistory: { cursor } },
        {
          onSent: () => order.push(label),
        },
      );
    const replies = [
      send("ordinary", "status", "saved"),
      send("cursorless", method, undefined),
      send("invalid", method, 42),
      send("first", method, "saved"),
      send("second", method, "saved"),
    ];
    expect(connection.frames.map((frame) => frame.method)).toEqual(
      supported ? ["connect", method] : ["connect"],
    );
    expect(order).toEqual(supported ? ["first"] : []);
    if (supported) {
      const connect = connection.frames[0];
      assert(connect);
      respond(
        connection,
        connect.id,
        {
          code: "UNAVAILABLE",
          message: "gateway starting",
          retryable: true,
          retryAfterMs: 1,
          details: { reason: "startup-sidecars", method: "connect" },
        },
        false,
      );
      await vi.advanceTimersByTimeAsync(1);
      expect(lastFrame(connection)).toEqual(connect);
      replies.push(send("after-retry", method, "saved"));
      expect(order).toEqual(["first"]);
    }
    receiveHello(connection);
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(
      supported
        ? ["first", "ordinary", "cursorless", "invalid", "second", "after-retry"]
        : ["ordinary", "cursorless", "invalid", "first", "second"],
    );
    for (const frame of connection.frames.slice(1)) {
      respond(connection, frame.id, {});
    }
    await Promise.all(replies);
    connection.close(1012, "reconnect");
    await vi.advanceTimersToNextTimerAsync();
  }
});

it("narrows opening history options from both public clients", () => {
  type Mode = GatewayProtocolRequestOptions["initialHistoryResponseWindow"];
  expectTypeOf<GatewayClientRequestOptions["initialHistoryResponseWindow"]>().toEqualTypeOf<Mode>();
  const beforeHelloMs = (mode: Mode) =>
    mode && mode !== true && mode !== "afterHello" ? mode.beforeHelloMs : undefined;
  expectTypeOf(beforeHelloMs).returns.toEqualTypeOf<number | undefined>();
});

const helloLimit = { beforeHelloMs: 20 };
function startCursorWindow(supported = true, cutoff?: typeof helloLimit, ms: number | null = 10) {
  const acceptance = createDeferred();
  const timing = vi.fn();
  const controller = new AbortController();
  const { client, connection } = startProtocolHarness({
    connectTimeoutMs: 200,
    onConnectHello: () => acceptance.promise,
    onConnectFailure: () => ({ keepOpen: true, closeCode: 1008, closeReason: "pairing pending" }),
    resolveClose: () => ({ retry: false, notify: false }),
    onRequestTiming: timing,
  });
  receiveConnectChallenge(connection, {
    nonce: "test",
    capabilities: supported ? ["chat-cursor-subscribe-pipeline-v1"] : [],
  });
  const method = "sessions.messages.subscribe";
  const result = client
    .request(
      method,
      { key: "main", initialHistory: { cursor: "saved" } },
      { timeoutMs: ms, signal: controller.signal, initialHistoryResponseWindow: cutoff },
    )
    .catch((error: unknown) => error);
  return { acceptance, client, connection, result, controller, method, timing };
}
const parse = JSON.parse;
function receiveAfter(ms: number, skew = 0) {
  const at = performance.now() + ms;
  const clock = vi.spyOn(performance, "now").mockReturnValue(at);
  vi.setSystemTime(Date.now() + ms + skew);
  vi.spyOn(JSON, "parse").mockImplementationOnce((text) => {
    clock.mockReturnValue(at + 2);
    vi.setSystemTime(Date.now() + 2);
    return parse(text);
  });
}
it.each([5, 9, 10, 11])("times replies from dispatch to receipt (%i ms)", async (ms) => {
  const { client, connection: socket } = startProtocolHarness({ connectTimeoutMs: 200 });
  socket.handlers.open();
  const options = { timeoutMs: 10, initialHistoryResponseWindow: "afterHello" } as const;
  const request = () => client.request("sessions.messages.subscribe", { key: "main" }, options);
  const held = request();
  const parked = client.request("sessions.list", {}, options);
  await vi.advanceTimersByTimeAsync(90);
  receive(socket, { type: "event", event: "connect.challenge", payload: { nonce: "test" } });
  await vi.advanceTimersByTimeAsync(150);
  const snapshot = { suspension: { phase: "draining" } };
  respond(socket, lastFrame(socket).id, { type: "hello-ok", snapshot });
  await vi.advanceTimersByTimeAsync(0);
  const check = async (result: Promise<unknown>) => {
    receiveAfter(ms, ms === 5 ? 1_000 : ms === 11 ? -1_000 : 0);
    respond(socket, lastFrame(socket).id, "history");
    await (ms < 10
      ? expect(result).resolves.toBe("history")
      : expect(result).rejects.toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: true }));
  };
  await check(held);
  await check(request());
  expect.soft(client.hasUnboundedPendingRequests).toBe(true);
  receive(socket, { type: "event", event: "gateway.suspension", payload: { phase: "accepting" } });
  expect(lastFrame(socket).method).toBe("sessions.list");
  expect(client.hasUnboundedPendingRequests).toBe(false);
  await check(parked);
});
it.each([true, false])("bounds only hello (pipeline=%s)", async (pipeline) => {
  const late = startCursorWindow(pipeline, helloLimit, null);
  const ready = startCursorWindow(pipeline, helloLimit, null);
  receiveAfter(19);
  receiveHello(ready.connection);
  setTimeout(() => ready.acceptance.resolve(), 21);
  await vi.advanceTimersByTimeAsync(21);
  expect(ready.client.hasUnboundedPendingRequests).toBe(true);
  respond(ready.connection, lastFrame(ready.connection).id, "ok");
  await expect(ready.result).resolves.toBe("ok");
  expect(late.timing).toHaveBeenCalledOnce();
  const timeout = { code: "CLIENT_TIMEOUT", requestSent: pipeline, timeoutMs: 20 };
  await expect(late.result).resolves.toMatchObject(timeout);
});
it.each([19, 20, "now", "microtask", "decoded"])("cursor at hello: %s", async (when) => {
  const { connection, result, acceptance, timing, method } = startCursorWindow(true, helloLimit);
  if (typeof when === "number") {
    await vi.advanceTimersByTimeAsync(when);
    receiveHello(connection);
  } else {
    receiveAfter(when === "decoded" ? 19 : 21);
    receiveHello(connection);
    if (when === "microtask") {
      await Promise.resolve();
    }
    respond(connection, lastFrame(connection).id, "history");
  }
  await vi.advanceTimersByTimeAsync(9);
  expect(timing.mock.calls.filter(([e]) => e.method === method)).toHaveLength(when === 19 ? 0 : 1);
  await vi.advanceTimersByTimeAsync(1);
  const timeout = { code: "CLIENT_TIMEOUT", requestSent: true, timeoutMs: when === 19 ? 10 : 20 };
  expect(await result).toEqual(when === "decoded" ? "history" : expect.objectContaining(timeout));
  acceptance.resolve();
});
it.each(["reply", "timeout"])(
  "starts the pipelined cursor response deadline at accepted hello: %s",
  async (outcome) => {
    const { acceptance, connection, result, method, timing } = startCursorWindow();
    const cursor = lastFrame(connection);
    expect(connection.frames.map((frame) => frame.method)).toEqual(["connect", method]);
    await vi.advanceTimersByTimeAsync(15);
    receiveHello(connection);
    await vi.advanceTimersByTimeAsync(9);
    expect(timing.mock.calls.filter(([event]) => event.method === method)).toHaveLength(0);
    if (outcome === "reply") {
      respond(connection, cursor.id, { kind: "delta" });
      await expect(result).resolves.toEqual({ kind: "delta" });
    } else {
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: true });
      respond(connection, cursor.id, { kind: "late" });
    }
    acceptance.resolve();
    await vi.advanceTimersByTimeAsync(30);
    expect(timing.mock.calls.filter(([event]) => event.method === method)).toHaveLength(1);
    expect(connection.frames).toHaveLength(2);
  },
);
it.each(["abort", "close", "reject", "no hello", "legacy"])(
  "settles a cursor during connection acquisition: %s",
  async (reason) => {
    const { client, connection, controller, result, method } = startCursorWindow(
      reason !== "legacy",
    );
    if (reason === "abort") {
      controller.abort();
    }
    if (reason === "close") {
      connection.close(1006, "gone");
    }
    if (reason === "reject") {
      const connect = connection.frames[0];
      assert(connect);
      respond(connection, connect.id, { code: "NOT_PAIRED", message: "pairing pending" }, false);
    }
    if (reason === "no hello") {
      await vi.advanceTimersByTimeAsync(200);
    }
    if (reason === "legacy") {
      await vi.advanceTimersByTimeAsync(10);
    }
    const error = await result;
    if (reason === "legacy") {
      expect(error).toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: false });
    } else if (reason === "reject") {
      expect(error).toMatchObject({ code: "NOT_PAIRED", message: "pairing pending" });
    } else if (reason === "no hello") {
      expect(error).toMatchObject({ message: "gateway closed (4000): connect timeout" });
    } else if (reason === "close") {
      expect(error).toMatchObject({ message: "gateway closed (1006): gone" });
    } else {
      expect(error).toMatchObject({
        message: "gateway request aborted for sessions.messages.subscribe",
      });
    }
    expect(connection.frames.map((frame) => frame.method)).toEqual(
      reason === "legacy" ? ["connect"] : ["connect", method],
    );
    if (reason === "reject") {
      expect(client.hasPendingRequests).toBe(false);
    }
  },
);
it("keeps the ordinary timeout for a cursor requested after hello", async () => {
  const { acceptance, client, connection, result, method } = startCursorWindow();
  const early = lastFrame(connection);
  receiveHello(connection);
  acceptance.resolve();
  await vi.advanceTimersByTimeAsync(0);
  respond(connection, early.id, "early");
  await expect(result).resolves.toBe("early");
  const next = client
    .request(method, { key: "main", initialHistory: { cursor: "next" } }, { timeoutMs: 10 })
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(10);
  await expect(next).resolves.toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: true });
  expect(connection.frames).toHaveLength(3);
});
it("retains the cursor deadline across a correlated startup retry", async () => {
  const { connection, result, method } = startCursorWindow();
  const cursor = lastFrame(connection);
  await vi.advanceTimersByTimeAsync(12);
  receiveHello(connection);
  await vi.advanceTimersByTimeAsync(6);
  respond(
    connection,
    cursor.id,
    {
      code: "UNAVAILABLE",
      message: "not ready",
      retryable: true,
      retryAfterMs: 2,
      details: { reason: "startup-sidecars", method },
    },
    false,
  );
  await vi.advanceTimersByTimeAsync(2);
  expect(connection.frames).toEqual([connection.frames[0], cursor, cursor]);
  await vi.advanceTimersByTimeAsync(2);
  await expect(result).resolves.toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: true });
});
it("stops releasing held requests when an earlier onSent closes before its close event", async () => {
  const { client, connection } = startProtocolHarness(
    { resolveClose: () => ({ retry: false, notify: false }) },
    { delayClose: true },
  );
  const first = client
    .request("first", {}, { onSent: () => client.closeSocket(4000, "retired by sent callback") })
    .catch((error: unknown) => error);
  const onSent = vi.fn();
  const second = client.request("second", {}, { onSent }).catch((error: unknown) => error);
  receiveConnectChallenge(connection);
  receiveHello(connection);
  await vi.advanceTimersByTimeAsync(0);
  expect(connection.frames.map((frame) => frame.method)).toEqual(["connect", "first"]);
  expect(onSent).not.toHaveBeenCalled();
  connection.handlers.close(4000, "retired by sent callback");
  for (const outcome of await Promise.all([first, second])) {
    expect(outcome).toHaveProperty("message", "gateway closed (4000): retired by sent callback");
  }
  expect(client.hasPendingRequests).toBe(false);
});
it.each(["abort", "timeout"])("retires an unsent pre-hello request on %s", async (retirement) => {
  const { client, connection } = startProtocolHarness();
  const controller = new AbortController();
  const onSent = vi.fn();
  const outcome = client
    .request(
      "sessions.create",
      {},
      {
        signal: controller.signal,
        timeoutMs: 5,
        retainSentResultOnAbort: true,
        onSent,
      },
    )
    .catch((error: unknown) => error);
  receiveConnectChallenge(connection);
  expect(onSent).not.toHaveBeenCalled();
  if (retirement === "abort") {
    controller.abort();
    await expect(outcome).resolves.toHaveProperty(
      "message",
      "gateway request aborted for sessions.create",
    );
  } else {
    await vi.advanceTimersByTimeAsync(5);
    await expect(outcome).resolves.toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: false });
  }
  receiveHello(connection);
  await vi.advanceTimersByTimeAsync(0);
  expect(connection.frames.map((frame) => frame.method)).toEqual(["connect"]);
  expect(onSent).not.toHaveBeenCalled();
  expect(client.hasPendingRequests).toBe(false);
});
it.each(["stop", "close"])("does not carry a pre-hello request across %s", async (retirement) => {
  const { client, connection, connections } = startProtocolHarness({
    resolveClose: () => ({ retry: false, notify: false }),
  });
  const onSent = vi.fn();
  const outcome = client.request("retired", {}, { onSent }).catch((error: unknown) => error);
  if (retirement === "stop") {
    client.stop();
  } else {
    connection.close(1012, "restart");
  }
  await expect(outcome).resolves.toHaveProperty(
    "message",
    retirement === "stop" ? "gateway client stopped" : "gateway closed (1012): restart",
  );
  expect(client.hasPendingRequests).toBe(false);
  client.start();
  const replacement = connections[1];
  assert(replacement);
  receiveConnectChallenge(replacement);
  receiveHello(replacement);
  await vi.advanceTimersByTimeAsync(0);
  const fresh = client.request("fresh");
  expect(replacement.frames.map((frame) => frame.method)).toEqual(["connect", "fresh"]);
  respond(replacement, lastFrame(replacement).id, { healthy: true });
  await expect(fresh).resolves.toEqual({ healthy: true });
  expect(onSent).not.toHaveBeenCalled();
});
it("does not release held requests when async hello acceptance retires its socket", async () => {
  const accepted = createDeferred();
  const onHello = vi.fn();
  const { client, connection, connections } = startProtocolHarness({
    onConnectHello: () => accepted.promise,
    onHello,
  });
  const onSent = vi.fn();
  const retired = client.request("retired", {}, { onSent }).catch((error: unknown) => error);
  receiveConnectChallenge(connection);
  receiveHello(connection);
  await vi.advanceTimersByTimeAsync(0);
  expect(connection.frames.map((frame) => frame.method)).toEqual(["connect"]);
  expect(onHello).not.toHaveBeenCalled();
  client.stop();
  client.start();
  accepted.resolve();
  await vi.advanceTimersByTimeAsync(0);
  await expect(retired).resolves.toHaveProperty("message", "gateway client stopped");
  expect(onSent).not.toHaveBeenCalled();
  expect(onHello).not.toHaveBeenCalled();
  const replacement = connections[1];
  assert(replacement);
  receiveConnectChallenge(replacement);
  receiveHello(replacement);
  await vi.advanceTimersByTimeAsync(0);
  expect(onHello).toHaveBeenCalledOnce();
  expect(replacement.frames.map((frame) => frame.method)).toEqual(["connect"]);
  expect(client.hasPendingRequests).toBe(false);
});

it("keeps a bundled subscription's response window when hello holds its dispatch", async () => {
  const { client, connection } = startProtocolHarness({
    handshake: { mode: "require-challenge", timeoutMs: 30_000 },
  });
  receiveConnectChallenge(connection);
  const key = "agent:main:selected";
  const initialHistory = {
    ok: true as const,
    payload: { messages: [{ role: "assistant", content: "Saved reply" }] },
  };
  const pending = getGatewaySessionMessageSubscriptionCoordinator(client)
    .acquire(key, { initialHistory: { limit: 24 } })
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(16_000);
  expect(connection.frames.map((frame) => frame.method)).toEqual(["connect"]);
  receiveHello(connection);
  await vi.advanceTimersByTimeAsync(16_000);
  expect(connection.frames.map((frame) => frame.method)).toEqual([
    "connect",
    "sessions.messages.subscribe",
  ]);
  respond(connection, lastFrame(connection).id, { key, initialHistory });
  await expect(pending).resolves.toMatchObject({ key, initialHistory });
});
