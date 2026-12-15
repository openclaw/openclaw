import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { ChannelHeartbeatAdapter } from "../../channels/plugins/types.adapters.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createLifecycleTypingManager } from "../lifecycle-typing.js";

let f: ReturnType<typeof fixture>;
beforeAll(async () => {
  await import("../../agents/agent-scope-config.js");
});
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  f = fixture();
});
afterEach(() => {
  f.manager.close();
  vi.useRealTimers();
});
type Options = Parameters<typeof createLifecycleTypingManager>[0];
type Defaults = NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>;
function fixture() {
  const defaults: Defaults = { timeoutSeconds: 120 };
  const state = { current: true, available: true };
  const started = createDeferredCore();
  const sendTyping = vi.fn(async () => started.resolve());
  const clearTyping = vi.fn(async () => {});
  const onError = vi.fn();
  const options: Options = {
    getConfig: () => ({ agents: { defaults } }),
    isAvailable: () => state.available,
    resolveAdapter: async () => ({ sendTypingGuarded: sendTyping, clearTyping }),
    onError,
  };
  const manager = createLifecycleTypingManager(options);
  const params = {
    channel: "telegram",
    to: "123",
    accountId: "work",
    threadId: 99,
    runId: "recovered-run",
    isCurrent: () => state.current,
  };
  return { manager, params, sendTyping, clearTyping, onError, state, defaults, options, started };
}
function typingConfig(typingMode?: "instant" | "never"): OpenClawConfig {
  return { agents: { defaults: { typingMode: "never" }, entries: { main: { typingMode } } } };
}
it("honors configured cadence beyond one minute and stops at settlement", async () => {
  f.defaults.typingIntervalSeconds = 10;
  const stop = f.manager.start(f.params);
  await f.started.promise;
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(f.sendTyping).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(55_001);
  expect(f.sendTyping).toHaveBeenCalledTimes(7);
  expect(f.sendTyping).toHaveBeenCalledWith(
    expect.objectContaining({ to: "123", accountId: "work", threadId: 99 }),
  );
  const count = f.sendTyping.mock.calls.length;
  stop();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(f.sendTyping).toHaveBeenCalledTimes(count);
  expect(f.clearTyping).toHaveBeenCalledOnce();
});
it.each(["retired", "gateway unavailable", "closed", "timed out"])(
  "stops when %s",
  async (state) => {
    f.defaults.timeoutSeconds = state === "timed out" ? 1 : 120;
    f.manager.start(f.params);
    await vi.advanceTimersByTimeAsync(0);
    if (state === "retired") {
      f.state.current = false;
    } else if (state === "gateway unavailable") {
      f.state.available = false;
    } else if (state === "closed") {
      f.manager.close();
    }
    await vi.advanceTimersByTimeAsync(state === "timed out" ? 5_000 : 10_000);
    expect(f.sendTyping).toHaveBeenCalledOnce();
    expect(f.clearTyping).toHaveBeenCalledOnce();
  },
);
it.each(["retired", "legacy"])("rejects a %s adapter after lookup", async (reason) => {
  const adapter = createDeferredCore<ChannelHeartbeatAdapter>();
  const sendTyping = vi.fn(async () => {});
  f.options.resolveAdapter = () => adapter.promise;
  f.manager.start(f.params);
  if (reason === "retired") {
    f.state.current = false;
  }
  adapter.resolve(reason === "legacy" ? { sendTyping } : { sendTypingGuarded: sendTyping });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sendTyping).not.toHaveBeenCalled();
  if (reason === "legacy") {
    expect(f.onError).not.toHaveBeenCalled();
  }
});
it("shares one loop for duplicate starts of the same recovered run", async () => {
  f.defaults.typingIntervalSeconds = 3;
  const first = f.manager.start(f.params);
  const second = f.manager.start(f.params);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.sendTyping).toHaveBeenCalledOnce();
  first();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(f.sendTyping).toHaveBeenCalledTimes(2);
  expect(f.clearTyping).not.toHaveBeenCalled();
  second();
  await vi.advanceTimersByTimeAsync(6_000);
  expect(f.sendTyping).toHaveBeenCalledTimes(2);
  expect(f.clearTyping).toHaveBeenCalledOnce();
});
it("keeps a keyed loop while any holder is current and stops when none is", async () => {
  f.defaults.typingIntervalSeconds = 3;
  const holders = { a: true, b: true };
  f.manager.start({ ...f.params, runId: "child-a", key: "wait", isCurrent: () => holders.a });
  f.manager.start({ ...f.params, runId: "child-b", key: "wait", isCurrent: () => holders.b });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(f.sendTyping).toHaveBeenCalledTimes(2);
  holders.a = false;
  await vi.advanceTimersByTimeAsync(3_000);
  expect(f.sendTyping).toHaveBeenCalledTimes(3);
  holders.a = true;
  holders.b = false;
  await vi.advanceTimersByTimeAsync(6_000);
  expect(f.sendTyping).toHaveBeenCalledTimes(3);
  expect(f.clearTyping).toHaveBeenCalledOnce();
});
it.each(["owner", "independent"] as const)(
  "treats any typing error after stop as a stop, not a failure (%s)",
  async (source) => {
    const resume = createDeferredCore();
    f.options.resolveAdapter = async () => ({
      sendTypingGuarded: async () => {
        f.started.resolve();
        await resume.promise;
        throw source === "owner"
          ? new DOMException("Chat action canceled", "AbortError")
          : new Error("socket closed");
      },
      clearTyping: f.clearTyping,
    });

    const stop = f.manager.start(f.params);
    await f.started.promise;
    stop();
    resume.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(f.clearTyping).toHaveBeenCalledOnce();
    expect(f.onError).not.toHaveBeenCalled();
  },
);
it("keeps typing through a transient failure", async () => {
  f.defaults.typingIntervalSeconds = 3;
  f.sendTyping.mockRejectedValueOnce(new Error("429 Too Many Requests"));
  expect(() => f.manager.start(f.params)).not.toThrow();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(9_000);
  expect(f.sendTyping).toHaveBeenCalledTimes(4);
  expect(f.onError).not.toHaveBeenCalled();
  expect(f.clearTyping).not.toHaveBeenCalled();
});
it("tells every holder when the loop stops on its own", async () => {
  f.sendTyping.mockRejectedValue(new Error("Typing unavailable"));
  const onStop = { a: vi.fn(), b: vi.fn() };
  f.manager.start({ ...f.params, key: "wait", onStop: onStop.a });
  f.manager.start({ ...f.params, runId: "other", key: "wait", onStop: onStop.b });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(onStop.a).toHaveBeenCalledOnce();
  expect(onStop.b).toHaveBeenCalledOnce();
  f.manager.close();
  const late = vi.fn();
  f.manager.start({ ...f.params, onStop: late });
  expect(late).toHaveBeenCalledOnce();
});
it("stops after five failures in a row and reports once", async () => {
  f.sendTyping.mockRejectedValue(new Error("Typing unavailable"));
  expect(() => f.manager.start(f.params)).not.toThrow();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.sendTyping).toHaveBeenCalledTimes(5);
  expect(f.onError).toHaveBeenCalledOnce();
  expect(f.clearTyping).toHaveBeenCalledOnce();
});
it.each([undefined, "instant"] as const)(
  "applies the %s override and live opt-out",
  async (initial) => {
    let mode: "instant" | "never" | undefined = initial;
    f.options.getConfig = () => typingConfig(mode);
    f.manager.start({ ...f.params, agentId: "main" });
    await vi.advanceTimersByTimeAsync(0);
    const calls = initial ? 1 : 0;
    expect(f.sendTyping).toHaveBeenCalledTimes(calls);
    mode = "never";
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.sendTyping).toHaveBeenCalledTimes(calls);
    expect(f.clearTyping).toHaveBeenCalledTimes(calls);
  },
);
