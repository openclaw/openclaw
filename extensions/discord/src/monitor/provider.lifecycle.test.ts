import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { getSessionBindingService } from "openclaw/plugin-sdk/conversation-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import {
  type BindingTargetKind,
  createAccountScopedConversationBindingManagerV2,
  resetAccountScopedConversationBindingsForTests,
} from "openclaw/plugin-sdk/thread-bindings-runtime";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { GatewayCloseCodes, type GatewayPlugin } from "../internal/gateway.js";
import { EMPTY_DISCORD_TEST_CONFIG } from "../test-support/config.js";
import {
  DISCORD_GATEWAY_TRANSPORT_ACTIVITY_EVENT,
  type MutableDiscordGateway,
} from "./gateway-handle.js";
import type { DiscordGatewayEvent } from "./gateway-supervisor.js";
import { createThreadBindingManager } from "./thread-bindings.manager.js";
import { resetThreadBindingsForTests } from "./thread-bindings.test-support.js";

type LifecycleParams = Parameters<
  typeof import("./provider.lifecycle.js").runDiscordGatewayLifecycle
>[0];
type MockGateway = {
  isConnected: boolean;
  options: GatewayPlugin["options"];
  disconnect: Mock<() => void>;
  connect: Mock<(resume?: boolean) => void>;
  emitter: EventEmitter;
};

vi.mock("openclaw/plugin-sdk/runtime-env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/runtime-env")>();
  return {
    ...actual,
    logVerbose: vi.fn(),
    warn: (message: string) => `warn:${message}`,
  };
});

const unregisterGateway = vi.hoisted(() => vi.fn());
vi.mock("./gateway-registry.js", () => ({ registerGateway: vi.fn(), unregisterGateway }));

describe("runDiscordGatewayLifecycle", () => {
  let runDiscordGatewayLifecycle: typeof import("./provider.lifecycle.js").runDiscordGatewayLifecycle;
  beforeAll(async () => {
    ({ runDiscordGatewayLifecycle } = await import("./provider.lifecycle.js"));
  });
  beforeEach(() => {
    vi.mocked(logVerbose).mockClear();
    unregisterGateway.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  function gatewayEvent(type: DiscordGatewayEvent["type"], message: string): DiscordGatewayEvent {
    const err = new Error(message);
    return { type, err, message: String(err), shouldStopLifecycle: type !== "other" };
  }

  function createHarness({
    ready = true,
    pending = [],
  }: {
    ready?: boolean;
    pending?: DiscordGatewayEvent[];
  } = {}) {
    const emitter = new EventEmitter();
    const gateway: MockGateway = {
      isConnected: ready,
      options: { intents: 0 },
      disconnect: vi.fn(),
      connect: vi.fn(),
      emitter,
    };
    const threadStop = vi.fn();
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    const abort = new AbortController();
    const listening = createDeferred<void>();
    let lifecycleHandler: ((event: DiscordGatewayEvent) => void) | undefined;
    const gatewaySupervisor = {
      attachLifecycle: vi.fn((handler: (event: DiscordGatewayEvent) => void) => {
        lifecycleHandler = handler;
        listening.resolve();
      }),
      detachLifecycle: vi.fn(() => {
        lifecycleHandler = undefined;
      }),
      drainPending: vi.fn((handler: (event: DiscordGatewayEvent) => "continue" | "stop") => {
        const queued = pending.splice(0);
        for (const event of queued) {
          if (handler(event) === "stop") {
            return "stop";
          }
        }
        return "continue";
      }),
      dispose: vi.fn(),
      emitter,
    };
    const statusSink = vi.fn<NonNullable<LifecycleParams["statusSink"]>>();
    const params: LifecycleParams = {
      accountId: "default",
      gateway: gateway as unknown as MutableDiscordGateway,
      runtime,
      isDisallowedIntentsError: () => false,
      voiceManager: null,
      voiceManagerRef: { current: null },
      threadBindings: { stop: threadStop },
      gatewaySupervisor,
      statusSink,
      abortSignal: abort.signal,
    };
    return {
      params,
      gateway,
      emitter,
      threadStop,
      runtime,
      gatewaySupervisor,
      statusSink,
      abort,
      listening: listening.promise,
      emitGatewayEvent: (event: DiscordGatewayEvent) => lifecycleHandler?.(event),
    };
  }

  function expectCleanup(h: ReturnType<typeof createHarness>, attaches: number, detaches = 2) {
    expect(h.gatewaySupervisor.attachLifecycle).toHaveBeenCalledTimes(attaches);
    expect(unregisterGateway).toHaveBeenCalledWith("default");
    expect(h.emitter.listenerCount("debug")).toBe(0);
    expect(h.emitter.listenerCount("warning")).toBe(0);
    expect(h.threadStop).toHaveBeenCalledOnce();
    expect(h.gatewaySupervisor.detachLifecycle).toHaveBeenCalledTimes(detaches);
  }

  it.each([
    ["debug", "Gateway websocket opened", false],
    ["debug", "Gateway websocket closed: 1001", true],
    ["debug", "Gateway reconnect scheduled in 1000ms (close, resume=true)", true],
    ["debug", "Gateway forcing fresh IDENTIFY after 3 failed resume attempts", true],
    ["warning", "High latency detected: 1200ms", true],
  ] as const)("logs %s: %s", async (event, message, promoted) => {
    const h = createHarness();
    const lifecycle = runDiscordGatewayLifecycle(h.params);
    try {
      await h.listening;
      h.emitter.emit(event, message);
      const verbose = `discord gateway${event === "warning" ? " warning" : ""}: ${message}`;
      expect(logVerbose).toHaveBeenCalledExactlyOnceWith(verbose);
      expect(h.runtime.log.mock.calls).toEqual(
        promoted ? [[event === "warning" ? `warn:${verbose}` : verbose]] : [],
      );
    } finally {
      h.abort.abort();
      await lifecycle;
    }
  });

  it("removes logging listeners on cleanup", async () => {
    const h = createHarness();
    const lifecycle = runDiscordGatewayLifecycle(h.params);
    await h.listening;
    h.abort.abort();
    await lifecycle;
    vi.mocked(logVerbose).mockClear();
    h.emitter.emit("debug", "Gateway websocket closed: 1001");
    h.emitter.emit("warning", "High latency detected: 1200ms");
    expect(logVerbose).not.toHaveBeenCalled();
    expect(h.runtime.log).not.toHaveBeenCalled();
  });

  function installVoice(h: ReturnType<typeof createHarness>, destroy: () => Promise<void>) {
    const autoJoin = vi.fn(async () => undefined);
    const voiceManager = { autoJoin, destroy } as unknown as NonNullable<
      LifecycleParams["voiceManager"]
    >;
    h.params.voiceManager = h.params.voiceManagerRef.current = voiceManager;
    return { autoJoin, voiceManager };
  }

  it("keeps other channels readable but fences writes while voice shutdown holds Discord", async () => {
    await withOpenClawTestState({ label: "discord-voice-binding-shutdown" }, async () => {
      const h = createHarness();
      const entered = createDeferred<void>();
      const finish = createDeferred<void>();
      installVoice(h, async () => {
        entered.resolve();
        await finish.promise;
      });
      const cfg = EMPTY_DISCORD_TEST_CONFIG;
      const stateKey = Symbol("sibling-channel");
      const sibling = createAccountScopedConversationBindingManagerV2<BindingTargetKind>({
        channel: "sibling",
        stateKey,
        cfg,
        toStoredTargetKind: (kind) => kind,
        toSessionBindingTargetKind: (kind) => kind,
      });
      const targetSessionKey = "agent:main:sibling";
      const service = getSessionBindingService();
      const scope = { channel: "discord", accountId: "default" };
      const reason = new Error("provider stopping");
      let lifecycle: ReturnType<typeof runDiscordGatewayLifecycle> | undefined;
      try {
        const bindings = await createThreadBindingManager(
          { cfg, persist: false, enableSweeper: false },
          { abortSignal: h.abort.signal },
        );
        assert(bindings);
        h.threadStop.mockImplementation(() => bindings.stop());
        lifecycle = runDiscordGatewayLifecycle(h.params);
        await Promise.race([h.listening, lifecycle]);
        await sibling.bindConversationAsync({
          targetSessionKey,
          targetKind: "session",
          conversationId: "other",
        });
        const threadId = "user:123";
        const record = await bindings.bindTarget({
          threadId,
          targetSessionKey: "agent:main:discord",
          targetKind: "session",
        });
        assert(record);
        h.abort.abort(reason);
        await Promise.race([entered.promise, lifecycle]);
        expect(h.threadStop).not.toHaveBeenCalled();
        await expect(service.listBySessionAsync(targetSessionKey)).resolves.toMatchObject([
          { conversation: { channel: "sibling", conversationId: "other" } },
        ]);
        const bindingId = "default:user:123";
        await expect(service.touchAsync(bindingId, record.lastActivityAt + 1, scope)).rejects.toBe(
          reason,
        );
        await expect(service.unbind({ scope, bindingId, reason: "manual" })).rejects.toBe(reason);
        expect(bindings.getByThreadId(threadId)).toBe(record);
      } finally {
        h.abort.abort();
        finish.resolve();
        try {
          await lifecycle;
        } finally {
          resetAccountScopedConversationBindingsForTests({ stateKey });
          await resetThreadBindingsForTests();
        }
      }
      expect(h.threadStop).toHaveBeenCalledOnce();
    });
  });

  it.each([false, true])("joins bindings after voice cleanup fails=%s", async (fails) => {
    const h = createHarness();
    const destroy = vi.fn(async () => {
      if (fails) {
        throw new Error("voice destroy failed");
      }
    });
    const { autoJoin, voiceManager } = installVoice(h, destroy);
    const entered = createDeferred<void>();
    const ready = createDeferred<void>();
    h.threadStop.mockImplementationOnce(async () => {
      entered.resolve();
      await ready.promise;
    });
    let settled = false;
    const lifecycle = runDiscordGatewayLifecycle(h.params).finally(() => {
      settled = true;
    });
    const outcome = expect(lifecycle).rejects.toThrow(
      fails ? "voice destroy failed" : "gateway wait failed",
    );
    try {
      await h.listening;
      h.emitGatewayEvent(gatewayEvent("fatal", "gateway wait failed"));
      await entered.promise;
      await Promise.resolve();
      expect(settled).toBe(false);
    } finally {
      ready.resolve();
      await outcome;
    }
    expectCleanup(h, 1);
    expect(autoJoin).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
    expect(h.params.voiceManagerRef.current).toBe(fails ? voiceManager : null);
  });

  it("throttles transport liveness and removes its listener on shutdown", async () => {
    const h = createHarness();
    const lifecycle = runDiscordGatewayLifecycle(h.params);
    await h.listening;
    expect(h.statusSink).toHaveBeenCalledWith(
      expect.objectContaining({
        connected: true,
        lifecycle: "ready",
        lastDisconnect: null,
      }),
    );
    const baseline = h.statusSink.mock.calls.length;
    for (const at of [100_000, 101_000, 131_000]) {
      h.emitter.emit(DISCORD_GATEWAY_TRANSPORT_ACTIVITY_EVENT, { at });
    }
    const now = vi.spyOn(Date, "now").mockReturnValue(200_000);
    try {
      h.emitter.emit(DISCORD_GATEWAY_TRANSPORT_ACTIVITY_EVENT, { at: Number.MAX_SAFE_INTEGER });
    } finally {
      now.mockRestore();
    }
    expect(h.statusSink.mock.calls.slice(baseline).map(([patch]) => patch)).toEqual([
      { lastTransportActivityAt: 100_000 },
      { lastTransportActivityAt: 131_000 },
      { lastTransportActivityAt: 200_000 },
    ]);
    h.abort.abort();
    await lifecycle;
    const calls = h.statusSink.mock.calls.length;
    h.emitter.emit(DISCORD_GATEWAY_TRANSPORT_ACTIVITY_EVENT, { at: Date.now() });
    expect(h.statusSink).toHaveBeenCalledTimes(calls);
  });

  it("aborts during READY retry backoff without reconnecting again", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const h = createHarness({ ready: false });
    h.params.abortSignal = abort.signal;
    const lifecycle = runDiscordGatewayLifecycle(h.params);
    await vi.advanceTimersByTimeAsync(15_250);
    expect(h.gateway.disconnect).toHaveBeenCalledOnce();
    expect(h.gateway.connect).toHaveBeenCalledOnce();
    expect(h.gatewaySupervisor.attachLifecycle).not.toHaveBeenCalled();
    abort.abort(new Error("shutdown"));
    await vi.advanceTimersByTimeAsync(0);
    await lifecycle;
    expectCleanup(h, 0, 2);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.gateway.connect).toHaveBeenCalledOnce();
  });

  it("keeps retrying startup readiness and publishes recovery once READY", async () => {
    vi.useFakeTimers();
    const h = createHarness({ ready: false });
    const lifecycle = runDiscordGatewayLifecycle(h.params);
    await vi.advanceTimersByTimeAsync(34_000);
    expect(h.gateway.disconnect).toHaveBeenCalledTimes(2);
    expect(h.gateway.connect).toHaveBeenCalledTimes(2);
    expect(h.gateway.connect).toHaveBeenCalledWith(false);
    expect(h.gatewaySupervisor.attachLifecycle).not.toHaveBeenCalled();
    expect(h.runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("gateway READY wait timed out after 15000ms"),
    );
    expect(h.statusSink).toHaveBeenCalledWith(
      expect.objectContaining({ connected: false, lifecycle: "recovering" }),
    );
    h.gateway.isConnected = true;
    await vi.advanceTimersByTimeAsync(2_500);
    h.abort.abort();
    await lifecycle;
    expect(h.statusSink).toHaveBeenCalledWith(
      expect.objectContaining({
        connected: true,
        lifecycle: "ready",
        lastDisconnect: null,
        lastError: null,
      }),
    );
    expectCleanup(h, 1);
  });

  it("handles queued disallowed intents without waiting for gateway events", async () => {
    const h = createHarness({
      pending: [gatewayEvent("disallowed-intents", "Fatal Gateway error: 4014")],
    });
    await runDiscordGatewayLifecycle(h.params);
    expect(h.runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("discord: gateway closed with code 4014"),
    );
    expectCleanup(h, 0, 1);
  });

  it("logs queued non-fatal startup errors and continues", async () => {
    const h = createHarness({ pending: [gatewayEvent("other", "transient startup error")] });
    const lifecycle = runDiscordGatewayLifecycle(h.params);
    await h.listening;
    h.abort.abort();
    await lifecycle;
    expect(h.runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("discord gateway error: Error: transient startup error"),
    );
    expectCleanup(h, 1);
  });

  it("treats abort-time live reconnect exhaustion as expected shutdown", async () => {
    const abort = new AbortController();
    const h = createHarness();
    h.params.abortSignal = abort.signal;
    h.gatewaySupervisor.attachLifecycle.mockImplementation(
      (handler: (event: DiscordGatewayEvent) => void) => {
        abort.signal.addEventListener(
          "abort",
          () =>
            handler(
              gatewayEvent(
                "reconnect-exhausted",
                "Max reconnect attempts (50) reached after close code 1005",
              ),
            ),
          { once: true },
        );
        queueMicrotask(() => abort.abort(new Error("shutdown")));
      },
    );
    await runDiscordGatewayLifecycle(h.params);
    expect(h.gatewaySupervisor.attachLifecycle).toHaveBeenCalledOnce();
    expect(h.runtime.log).toHaveBeenCalledWith(
      expect.stringContaining("treating reconnect-exhausted during expected shutdown as clean"),
    );
    expect(h.runtime.log).toHaveBeenCalledWith(
      expect.stringContaining("Max reconnect attempts (50) reached after close code 1005"),
    );
    expect(h.runtime.error).not.toHaveBeenCalledWith(
      expect.stringContaining("discord gateway reconnect-exhausted"),
    );
    expectCleanup(h, 1, 2);
  });

  it("surfaces fatal startup errors while waiting for READY", async () => {
    vi.useFakeTimers();
    const pending: DiscordGatewayEvent[] = [];
    const h = createHarness({ ready: false, pending });
    setTimeout(() => pending.push(gatewayEvent("fatal", "Fatal Gateway error: 4001")), 1_000);
    const lifecycle = runDiscordGatewayLifecycle(h.params);
    const outcome = expect(lifecycle).rejects.toThrow(
      "discord gateway fatal: Error: Fatal Gateway error: 4001",
    );
    await vi.advanceTimersByTimeAsync(1_500);
    await outcome;
    expect(h.runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("discord gateway fatal: Error: Fatal Gateway error: 4001"),
    );
    expect(h.gateway.disconnect).not.toHaveBeenCalled();
    expect(h.gateway.connect).not.toHaveBeenCalled();
    expectCleanup(h, 0, 1);
  });

  it("publishes blocked lifecycle for a fatal authentication close", async () => {
    const h = createHarness();
    const code = GatewayCloseCodes.AuthenticationFailed;
    const lifecycle = runDiscordGatewayLifecycle(h.params);
    await h.listening;
    h.emitter.emit("debug", `Gateway websocket closed: ${code}`);
    h.abort.abort();
    await lifecycle;
    expect(h.statusSink).toHaveBeenCalledWith(
      expect.objectContaining({
        connected: false,
        lifecycle: "blocked",
        terminalDisconnect: true,
        lastError: `Gateway websocket closed: ${code}`,
        lastDisconnect: expect.objectContaining({ status: code }),
      }),
    );
  });

  it.each(["fatal", "reconnect-exhausted"] as const)(
    "settles live %s without disabling account recovery",
    async (type) => {
      const h = createHarness();
      const lifecycle = runDiscordGatewayLifecycle(h.params);
      const outcome = expect(lifecycle).rejects.toThrow(`discord gateway ${type}: Error: boom`);
      await h.listening;
      h.emitGatewayEvent(gatewayEvent(type, "boom"));
      await outcome;
      expect(h.gateway.disconnect).toHaveBeenCalledOnce();
      expect(h.statusSink).not.toHaveBeenCalledWith(
        expect.objectContaining({ terminalDisconnect: true }),
      );
      expect(h.statusSink).not.toHaveBeenCalledWith(
        expect.objectContaining({ lifecycle: "blocked" }),
      );
      expectCleanup(h, 1);
    },
  );

  it("force-stops through the runtime readiness deadline and disconnects", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const lifecycle = runDiscordGatewayLifecycle(h.params);
    const outcome = expect(lifecycle).rejects.toThrow(
      "discord gateway opened but did not reach READY within 30000ms",
    );
    await h.listening;
    h.gateway.isConnected = false;
    h.emitter.emit("debug", "Gateway websocket opened");
    await vi.advanceTimersByTimeAsync(30_000);
    await outcome;
    expect(h.gateway.disconnect).toHaveBeenCalledOnce();
    expectCleanup(h, 1);
  });

  it("keeps the lifecycle handler active until disconnect returns on abort", async () => {
    const h = createHarness();
    h.gateway.disconnect.mockImplementation(() => {
      h.emitGatewayEvent(gatewayEvent("fatal", "disconnect emitted error"));
    });
    const lifecycle = runDiscordGatewayLifecycle(h.params);
    await h.listening;
    h.abort.abort();
    await expect(lifecycle).resolves.toBeUndefined();
    expect(h.runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("discord gateway fatal: Error: disconnect emitted error"),
    );
    expect(h.gateway.disconnect).toHaveBeenCalledOnce();
    expectCleanup(h, 1);
  });

  it("keeps the original rejection when disconnect emits another stop event", async () => {
    const h = createHarness();
    h.gateway.disconnect.mockImplementation(() => {
      h.emitGatewayEvent(gatewayEvent("fatal", "second failure"));
    });
    const lifecycle = runDiscordGatewayLifecycle(h.params);
    const outcome = expect(lifecycle).rejects.toThrow(
      "discord gateway fatal: Error: first failure",
    );
    await h.listening;
    h.emitGatewayEvent(gatewayEvent("fatal", "first failure"));
    await outcome;
    expect(h.runtime.error.mock.calls).toEqual([
      [expect.stringContaining("discord gateway fatal: Error: first failure")],
      [expect.stringContaining("discord gateway fatal: Error: second failure")],
    ]);
    expect(h.gateway.disconnect).toHaveBeenCalledOnce();
    expectCleanup(h, 1);
  });

  it("publishes recovery through socket close, scheduled reconnect, and READY", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const lifecycle = runDiscordGatewayLifecycle(h.params);
    await h.listening;
    h.gateway.isConnected = false;
    h.emitter.emit("debug", "Gateway websocket closed: 1006");
    expect(h.statusSink).toHaveBeenLastCalledWith(
      expect.objectContaining({
        connected: false,
        lifecycle: "recovering",
        lastDisconnect: expect.objectContaining({ status: 1006 }),
      }),
    );
    const reconnect = "Gateway reconnect scheduled in 1000ms (zombie, resume=true)";
    h.emitter.emit("debug", reconnect);
    expect(h.statusSink).toHaveBeenLastCalledWith(
      expect.objectContaining({
        connected: false,
        lifecycle: "recovering",
        lastError: reconnect,
      }),
    );
    h.emitter.emit("debug", "Gateway websocket opened");
    expect(h.statusSink).toHaveBeenLastCalledWith(expect.objectContaining({ connected: false }));
    setTimeout(() => {
      h.gateway.isConnected = true;
    }, 1_000);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(h.statusSink).toHaveBeenLastCalledWith(
      expect.objectContaining({ connected: true, lifecycle: "ready", lastDisconnect: null }),
    );
    h.abort.abort();
    await lifecycle;
  });
});
