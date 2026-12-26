import { expect, it, onTestFinished, vi } from "vitest";
import { FIRST_REPLY_TIMEOUT_MS } from "../../../packages/gateway-protocol/src/long-operation-receipts.js";
import { createBroadcastPeer } from "../server-broadcast.test-support.js";
import { InitialPresence } from "./initial-presence.js";

const params = { key: "main", initialHistory: { limit: 1 } };
const success = { subscribed: true, initialHistory: { ok: true } };

function setup(deferred: boolean | undefined, startup = true) {
  vi.useFakeTimers();
  const controller = new AbortController();
  const { client } = createBroadcastPeer("joining");
  client.connectionSignal = controller.signal;
  client.presenceDeferred = deferred;
  client.connect.caps = ["hello-presence-self", "presence-deltas"];
  if (startup) {
    client.connect.caps.push("chat-startup-commands-on-demand");
  }
  const wire = { ping: vi.fn(), once: vi.fn(), off: vi.fn() };
  client.webSocket = wire;
  const gate = new InitialPresence();
  const hello = gate.hold(client);
  const refresh = vi.fn();
  const excluded = gate.exclude(refresh);
  onTestFinished(() => {
    controller.abort();
    vi.useRealTimers();
  });
  return { controller, client, wire, hello, refresh, excluded, gate };
}

it.each([undefined, true])("leaves legacy and explicitly deferred rosters alone (%s)", (mode) => {
  const { hello, excluded } = setup(mode);
  expect(hello).toBeUndefined();
  expect(excluded).toBeUndefined();
});

it("does not hold automatic rosters for pre-startup delta clients", () => {
  const { hello, excluded } = setup(false, false);
  expect(hello).toBeUndefined();
  expect(excluded).toBeUndefined();
});

it("bounds the grace from hello delivery without an initial history request", () => {
  const { client, hello, refresh, excluded, gate } = setup(false);
  expect(excluded).toEqual(new Set(["joining"]));
  vi.advanceTimersByTime(1000);
  hello?.();
  expect(gate.prepareSubscription(client, { key: "main" })).toBeUndefined();
  vi.advanceTimersByTime(4999);
  expect(refresh).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(refresh).toHaveBeenCalledExactlyOnceWith(client);
});

it("keeps the hello deadline until subscription admission and ignores late admission", () => {
  const { client, hello, refresh, gate } = setup(false);
  hello?.();
  vi.advanceTimersByTime(1500);
  const pending = gate.prepareSubscription(client, params);
  expect(pending).toBeDefined();
  expect(refresh).not.toHaveBeenCalled();
  vi.advanceTimersByTime(3500);
  expect(refresh).toHaveBeenCalledExactlyOnceWith(client);
  pending?.applied();
  expect(pending?.observeResponse(success)).toBeUndefined();
  pending?.settle();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["refused", "history error", "serialization error", "write error"])(
  "releases without waiting for a drain on %s",
  (failure) => {
    const { client, hello, refresh, wire, gate } = setup(false);
    hello?.();
    const subscription = gate.prepareSubscription(client, params);
    if (failure !== "refused") {
      subscription?.applied();
    }
    const observe = subscription?.observeResponse(
      failure === "history error" ? { subscribed: true, initialHistory: { ok: false } } : success,
    );
    if (failure === "refused" || failure === "history error") {
      expect(observe).toBeUndefined();
    } else {
      expect(observe).toBeTypeOf("function");
    }
    const complete = failure === "write error" ? observe?.(10) : undefined;
    subscription?.settle();
    if (complete) {
      expect(refresh).not.toHaveBeenCalled();
      complete(new Error("write failed"));
    }
    expect(refresh).toHaveBeenCalledExactlyOnceWith(client);
    expect(wire.ping).not.toHaveBeenCalled();
    expect(gate.exclude(refresh)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(["abort", "timeout", "pong"])("cleans up a pipelined write on %s", (end) => {
  const { client, controller, wire, hello, refresh, gate } = setup(false);
  hello?.();
  vi.advanceTimersByTime(1500);
  const other = gate.prepareSubscription(client, params);
  const subscription = gate.prepareSubscription(client, params);
  subscription?.applied();
  other?.settle();
  expect(gate.prepareSubscription(client, params)).toBeUndefined();
  vi.advanceTimersByTime(5000);
  expect(refresh).not.toHaveBeenCalled();
  const complete = subscription?.observeResponse(success)?.(10);
  subscription?.settle();
  expect(refresh).not.toHaveBeenCalled();
  complete?.();
  expect(wire.ping).toHaveBeenCalledTimes(1);
  const onPong = wire.once.mock.calls[0]?.[1];
  expect(onPong).toBeTypeOf("function");
  onPong(Buffer.from("unrelated"));
  expect(wire.once).toHaveBeenCalledTimes(2);
  expect(refresh).not.toHaveBeenCalled();
  if (end === "abort") {
    controller.abort();
  } else if (end === "pong") {
    onPong(Buffer.from("presence-drain"));
    expect(refresh).toHaveBeenCalledExactlyOnceWith(client);
  }
  vi.advanceTimersByTime(2 * FIRST_REPLY_TIMEOUT_MS);
  expect(refresh).toHaveBeenCalledTimes(end === "abort" ? 0 : 1);
  expect(wire.off).toHaveBeenCalledExactlyOnceWith("pong", onPong);
  expect(gate.exclude(refresh)).toBeUndefined();
});
