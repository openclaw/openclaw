import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emitAgentEvent, resetAgentEventsForTest } from "../../infra/agent-events.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { loggingState } from "../../logging/state.js";
import {
  clearPluginHostRuntimeState,
  dispatchPluginAgentEventSubscriptions,
} from "../host-hook-runtime.js";
import { createEmptyPluginRegistry } from "../registry-empty.js";
import { registrationFixture } from "../registry-registration.test-support.js";
import { setActivePluginRegistry } from "../runtime.js";
import type { OpenClawPluginApi } from "../types.js";

type Subscription = Parameters<OpenClawPluginApi["registerAgentEventSubscription"]>[0];
function subscribe(options: Omit<Subscription, "id" | "handle">) {
  const handle = vi.fn<Subscription["handle"]>();
  const { register, registry } = registrationFixture();
  register({ id: "event-payload" }, (api) => {
    api.agent.events.registerAgentEventSubscription({ id: "events", handle, ...options });
  });
  return {
    handle,
    send: (data: Record<string, unknown>, sessionKey?: string) => {
      const preamble = { retainedText: "original preamble" };
      const event = {
        runId: "run-payload",
        seq: 1,
        ts: 0,
        stream: "tool",
        sessionKey,
        data,
        preamble,
      };
      dispatchPluginAgentEventSubscriptions({
        registry,
        event,
        isLive: () => true,
      });
      return event;
    },
  };
}

afterEach(() => {
  setActivePluginRegistry(createEmptyPluginRegistry());
  clearPluginHostRuntimeState();
  resetAgentEventsForTest();
});

describe("agent event subscription payloads", () => {
  it("delivers plugin observers without inheriting the emitting turn's async context", async () => {
    const scope = new AsyncLocalStorage<object>();
    const retained = {};
    const observed = Promise.withResolvers<object | undefined>();
    const { register, registry } = registrationFixture();
    register({ id: "detached-observer" }, (api) => {
      api.agent.events.registerAgentEventSubscription({
        id: "tools",
        streams: ["tool"],
        async handle() {
          await Promise.resolve();
          observed.resolve(scope.getStore());
        },
      });
    });
    setActivePluginRegistry(registry);
    scope.run(retained, () => {
      emitAgentEvent({ runId: "detached-turn", stream: "tool", data: {} });
      expect(scope.getStore()).toBe(retained);
    });
    expect(await observed.promise).toBeUndefined();
  });

  it("warns once when a plugin exceeds 100 pending callbacks and rearms after they drain", async () => {
    const warn = vi.fn();
    const originalConsole = loggingState.rawConsole;
    loggingState.rawConsole = { log: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
    setLoggerOverride({ level: "silent", consoleLevel: "warn", consoleStyle: "compact" });
    try {
      let gate = Promise.withResolvers<void>();
      const { register, registry } = registrationFixture();
      register({ id: "backlogged-observer" }, (api) => {
        api.agent.events.registerAgentEventSubscription({
          id: "tools",
          streams: ["tool"],
          handle: () => gate.promise,
        });
      });
      setActivePluginRegistry(registry);
      for (let episode = 0; episode < 2; episode++) {
        warn.mockClear();
        for (let index = 0; index < 103; index++) {
          emitAgentEvent({ runId: `turn-${episode}-${index}`, stream: "tool", data: {} });
          expect(warn).toHaveBeenCalledTimes(index < 100 ? 0 : 1);
        }
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("plugin=backlogged-observer stream=tool pending=101"),
        );
        gate.resolve();
        await setImmediate();
        gate = Promise.withResolvers<void>();
      }
    } finally {
      loggingState.rawConsole = originalConsole;
      setLoggerOverride(null);
      resetLogger();
    }
  });

  it.each([
    { phases: undefined, payload: undefined },
    { phases: [], payload: "full" as const },
    { phases: [" start "], payload: undefined },
    { phases: [" start "], payload: "metadata" as const },
  ])(
    "filters event phases before cloning with phases=$phases and payload=$payload",
    async ({ phases, payload }) => {
      const { handle, send } = subscribe({ streams: ["tool"], phases, payload });
      const filtered = Boolean(phases?.length);
      for (const phase of ["start", "update", "result", undefined, 1, null]) {
        let payloadReads = 0;
        const data = {
          phase,
          get result() {
            payloadReads++;
            return { text: "tool output" };
          },
        };
        handle.mockClear();
        send(data);
        const delivered = !filtered || phase === "start";
        expect(handle).toHaveBeenCalledTimes(delivered ? 1 : 0);
        expect(payloadReads).toBe(delivered && payload !== "metadata" ? 1 : 0);
      }
      await setImmediate();
    },
  );

  it.each([undefined, "full", "metadata"] as const)(
    "delivers an isolated event snapshot with payload=%s",
    async (payload) => {
      const { handle, send } = subscribe({ payload });
      let payloadReads = 0;
      const primitives = {
        phase: "result",
        empty: "",
        boundary: "a".repeat(256),
        count: 42,
        enabled: false,
        missing: null,
        ["__proto__"]: "literal metadata",
      };
      const full = () => ({
        long: "a".repeat(257),
        nested: { text: "tool output" },
        array: [1, 2],
        absent: undefined,
      });
      const data = {
        ...primitives,
        ...full(),
        ...(payload === "metadata" ? { callback: () => undefined, bigint: 1n } : {}),
        get result() {
          payloadReads++;
          if (payload === "metadata") {
            throw new Error("Metadata must not read payload accessors");
          }
          return { text: "getter output" };
        },
      };
      Object.setPrototypeOf(data, { inherited: "not own" });
      Object.defineProperty(data, "hidden", { value: "not enumerable" });
      const event = send(data, "agent:main:main");
      expect(handle).toHaveBeenCalledTimes(1);
      const delivered = handle.mock.calls[0]![0];
      const expectedData =
        payload === "metadata"
          ? primitives
          : { ...primitives, ...full(), result: { text: "getter output" } };
      expect(delivered).toEqual({ ...event, data: expectedData });
      expect(payloadReads).toBe(payload === "metadata" ? 0 : 1);
      expect(delivered === event).toBe(false);
      expect(delivered.data === data).toBe(false);
      delivered.data.phase = "changed";
      expect(data.phase).toBe("result");
      delete delivered.data.count;
      expect(data.count).toBe(42);
      delivered.preamble!.retainedText = "changed preamble";
      expect(event.preamble.retainedText).toBe("original preamble");
      if (payload !== "metadata") {
        expect(delivered.data.nested).not.toBe(data.nested);
      }
      await setImmediate();
    },
  );
});
