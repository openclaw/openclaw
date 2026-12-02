import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  emitAgentAuditEvent,
  emitAgentEvent,
  onAgentEvent,
  onAgentEventForRun,
  resetAgentEventsForTest,
  type AgentEventPayload,
} from "../../infra/agent-events.js";
import { registerAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  clearPluginHostRuntimeState,
  dispatchPluginAgentEventSubscriptions,
} from "../host-hook-runtime.js";
import { createEmptyPluginRegistry } from "../registry-empty.js";
import { registrationFixture } from "../registry-registration.test-support.js";
import { setActivePluginRegistry, waitForPluginRegistryRetirement } from "../runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "../runtime/gateway-request-scope.js";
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
  it("routes exec audit to explicit subscriptions on a separate run sequence", async () => {
    const runId = "exec-audit-probe";
    const explicit = vi.fn<Subscription["handle"]>();
    const wildcard = vi.fn<Subscription["handle"]>();
    const emptyFilter = vi.fn<Subscription["handle"]>();
    const { register, registry } = registrationFixture();
    register({ id: "event-payload" }, (api) => {
      const registerEvent = api.agent.events.registerAgentEventSubscription;
      registerEvent({ id: "explicit", streams: ["exec_audit", "lifecycle"], handle: explicit });
      registerEvent({ id: "wildcard", handle: wildcard });
      registerEvent({ id: "empty", streams: [], handle: emptyFilter });
    });
    setActivePluginRegistry(registry);
    const global = vi.fn<(event: AgentEventPayload) => void>();
    const forRun = vi.fn<(event: AgentEventPayload) => void>();
    onAgentEvent(global);
    onAgentEventForRun(runId, forRun);

    emitAgentEvent({ runId, stream: "tool", data: { phase: "start" } });
    registerAgentRunContext(runId, { sessionKey: "main" });
    emitAgentEvent({ runId, stream: "exec_audit", data: { phase: "attempt_started" } });
    emitAgentAuditEvent({
      runId: "synthetic-audit",
      stream: "lifecycle",
      data: { phase: "start", startedAt: 1 },
    });
    emitAgentEvent({ runId, stream: "exec_audit", data: { phase: "attempt_completed" } });
    emitAgentEvent({ runId, stream: "tool", data: { phase: "result" } });

    for (const listener of [global, forRun, wildcard, emptyFilter]) {
      expect(listener.mock.calls.map(([event]) => [event.stream, event.seq])).toEqual([
        ["tool", 1],
        ["tool", 2],
      ]);
    }
    expect(explicit.mock.calls.map(([event]) => [event.stream, event.seq])).toEqual([
      ["exec_audit", 1],
      ["exec_audit", 2],
    ]);
    await setImmediate();
  });

  it.each(["lifecycle", "tool"])(
    "rejects unmatched %s events without entering plugin execution",
    (stream) => {
      const { handle, send } = subscribe({ streams: [stream], phases: ["start"] });
      const enter = vi.spyOn(AsyncLocalStorage.prototype, "enterWith");
      try {
        send({ phase: "update" });
        expect(handle).not.toHaveBeenCalled();
        expect(enter).not.toHaveBeenCalled();
      } finally {
        enter.mockRestore();
      }
    },
  );

  it("keeps matched listeners in their own generation across registry replacement", async () => {
    const observed: unknown[] = [];
    const fixtures = [registrationFixture(), registrationFixture()];
    let oldHandle: Subscription["handle"] | undefined;
    for (const [generation, fixture] of fixtures.entries()) {
      for (const id of ["first", "second"]) {
        fixture.register({ id }, (api) => {
          api.agent.events.registerAgentEventSubscription({
            id: "events",
            streams: ["tool"],
            phases: ["start"],
            async handle() {
              await Promise.resolve();
              const scope = getPluginRuntimeGatewayRequestScope();
              observed.push([
                generation,
                scope?.pluginId,
                scope?.pluginRegistry === fixture.registry,
              ]);
            },
          });
        });
      }
      oldHandle ??= fixture.registry.agentEventSubscriptions[0]!.subscription.handle;
      setActivePluginRegistry(fixture.registry);
      emitAgentEvent({ runId: "generation-probe", stream: "tool", data: { phase: "start" } });
      await setImmediate();
      expect(getPluginRuntimeGatewayRequestScope()).toBeUndefined();
    }
    expect(observed).toEqual([
      [0, "first", true],
      [0, "second", true],
      [1, "first", true],
      [1, "second", true],
    ]);
    const oldRegistry = fixtures[0]!.registry;
    await waitForPluginRegistryRetirement(oldRegistry);
    const retiredHandle = oldHandle!;
    expect(() =>
      retiredHandle(
        { runId: "retired", seq: 1, ts: 0, stream: "tool", data: { phase: "start" } },
        { getRunContext: () => undefined, setRunContext() {}, clearRunContext() {} },
      ),
    ).toThrow("reloaded or disabled");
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
