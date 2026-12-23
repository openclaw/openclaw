import { expect, it, onTestFinished, vi } from "vitest";
import { holdReconnectReply } from "../test-helpers/reconnect-reply.ts";
import {
  createGatewayHarness,
  createHello,
  flushSync,
} from "./session-pull-requests.test-support.ts";
import { sessionPullRequestsForGateway } from "./session-pull-requests.ts";

it.each(["retry", "retired watch", "reconnect"] as const)(
  "scopes explicit Details priority to the unacknowledged refresh: %s",
  async (outcome) => {
    vi.useFakeTimers();
    const harness = createGatewayHarness();
    const { gateway, request } = harness;
    const client = gateway.snapshot.client!;
    const release = holdReconnectReply(client);
    const store = sessionPullRequestsForGateway(gateway);
    const owner = {};
    const key = "agent:main:active";
    onTestFinished(() => {
      store.unwatch(owner);
      vi.useRealTimers();
    });
    store.watch(owner, [key], { foreground: true, automatic: true });
    await flushSync();
    expect(request).not.toHaveBeenCalled();
    request.mockRejectedValueOnce(new Error("temporarily unavailable"));
    expect(store.refresh(key)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]?.[1]).toEqual({ sessionKeys: [key], refreshSessionKeys: [key] });
    if (outcome === "retired watch") {
      store.watch(owner, ["agent:main:other"], { foreground: true, automatic: true });
    } else if (outcome === "reconnect") {
      harness.setSnapshot({ ...gateway.snapshot, phase: "reconnecting", hello: null });
      harness.setSnapshot({ ...gateway.snapshot, phase: "connected", hello: createHello() });
    }
    await vi.advanceTimersByTimeAsync(30_000);
    if (outcome === "retry") {
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls[1]?.[1]).toEqual({ sessionKeys: [key], refreshSessionKeys: [key] });
      store.refresh(key, { automatic: true });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(request).toHaveBeenCalledTimes(2);
    } else {
      expect(request).toHaveBeenCalledOnce();
    }
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(outcome === "retry" ? 3 : 2);
  },
);

it("refreshes only the explicitly opened pane during the foreground hold", async () => {
  vi.useFakeTimers();
  const { gateway, request } = createGatewayHarness();
  const release = holdReconnectReply(gateway.snapshot.client!);
  const store = sessionPullRequestsForGateway(gateway);
  const first = {},
    second = {};
  const active = "agent:main:active";
  const other = "agent:main:other";
  onTestFinished(() => {
    store.unwatch(first);
    store.unwatch(second);
    vi.useRealTimers();
  });
  store.watch(first, [active], { foreground: true, automatic: true });
  store.watch(second, [other], { foreground: true, automatic: true });
  expect(store.refresh(other, { automatic: true })).toBe(true);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(request).not.toHaveBeenCalled();
  expect(store.refresh(active)).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]?.[1]).toEqual({
    sessionKeys: [active, other],
    refreshSessionKeys: [active],
  });
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]?.[1]).toEqual({
    sessionKeys: [active, other],
    refreshSessionKeys: [other],
  });
});
