import { expect, it, onTestFinished, vi } from "vitest";
import { FIRST_REPLY_TIMEOUT_MS } from "../../../packages/gateway-protocol/src/long-operation-receipts.js";
import { createBroadcastPeer } from "../server-broadcast.test-support.js";
import { InitialPresence, noteInitialPresenceSubscription } from "./initial-presence.js";

function setup(deferred: boolean | undefined) {
  vi.useFakeTimers();
  const controller = new AbortController();
  const { client } = createBroadcastPeer("joining");
  client.connectionSignal = controller.signal;
  client.presenceDeferred = deferred;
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

it("bounds the grace from hello delivery without an initial history request", () => {
  const { client, hello, refresh, excluded } = setup(false);
  expect(excluded).toEqual(new Set(["joining"]));
  vi.advanceTimersByTime(1000);
  hello?.();
  expect(noteInitialPresenceSubscription(client, { key: "main" })).toBeUndefined();
  vi.advanceTimersByTime(499);
  expect(refresh).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(refresh).toHaveBeenCalledExactlyOnceWith(client);
});

it("keeps a late opening subscription ahead of the initial roster but bounds a missing one", () => {
  const waiting = setup(false);
  waiting.client.connect.caps = ["chat-startup-commands-on-demand"];
  waiting.hello?.();
  vi.advanceTimersByTime(1500);
  expect(waiting.refresh).not.toHaveBeenCalled();
  vi.advanceTimersByTime(3500);
  expect(waiting.refresh).toHaveBeenCalledExactlyOnceWith(waiting.client);
});

it.each(["abort", "timeout", "pong"])("cleans up a pipelined write on %s", (end) => {
  const { client, controller, wire, hello, refresh, gate } = setup(false);
  const params = { key: "main", initialHistory: { limit: 1 } };
  client.connect.caps = ["chat-startup-commands-on-demand"];
  hello?.();
  vi.advanceTimersByTime(1500);
  const observer = noteInitialPresenceSubscription(client, params);
  expect(noteInitialPresenceSubscription(client, params)).toBeUndefined();
  vi.advanceTimersByTime(1000);
  expect(refresh).not.toHaveBeenCalled();
  observer?.(10)();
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
