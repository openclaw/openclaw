import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  emitAgentEvent as emitRuntimeAgentEvent,
  getAgentEventLifecycleGeneration,
  onAgentRuntimeEvent,
  resetAgentEventsForTest,
  withAgentRunLifecycleGeneration,
} from "../infra/agent-events.js";
import {
  clearAgentRunContext as clearRegisteredAgentRunContext,
  registerAgentRunContext,
} from "../infra/agent-run-registry.js";
import { abortChatRunById } from "./chat-abort.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";
import { subscribeAgentEvents } from "./server-chat.agent-events.test-helpers.js";
import { registerRpcSourceForTest } from "./server-methods/rpc-source-fixtures.test-support.js";
import * as sessionEventRows from "./session-event-prepared-row.js";
import type { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import { claimRpcSourceForTest } from "./test-helpers.rpc-source.js";

// mock-isolation: Publication tests use injected persistence without operator config or SQLite.
vi.mock("../config/io.js", () => ({ getRuntimeConfig: () => ({}) }));
// mock-isolation: No restart marker exists in this fixture; the real admission owner still orders reads.
vi.mock("./session-utils-store-worker.js", () => ({
  loadGatewaySessionEntryReadOnlyInWorker: async () => undefined,
}));

describe("single lifecycle publication", () => {
  const persistGatewaySessionLifecycleEventMock = vi.fn<typeof persistGatewaySessionLifecycleEvent>(
    async () => {},
  );
  beforeEach(() => {
    resetAgentEventsForTest();
    persistGatewaySessionLifecycleEventMock.mockClear();
  });
  afterEach(() => resetAgentEventsForTest());

  function createHarness() {
    return createAgentEventTestHarness({
      persistGatewaySessionLifecycleEventForEvent: persistGatewaySessionLifecycleEventMock,
    });
  }

  // An automatic turn (a Goal continuation) is an ordinary running run: the sidebar sees it start
  // and end, so it shows as working and can be stopped, even when it then ends with NO_REPLY.
  it("publishes an automatic turn's start and end like any run, also when it ends silent", async () => {
    const sessionKey = "agent:main:quiet-goal";
    const runId = "quiet-goal";
    const h = createAgentEventTestHarness({ resolveSessionKeyForRun: () => sessionKey });
    onTestFinished(async () => {
      await h.handler.dispose();
      h.chatRunState.clear();
    });
    h.sessionEventSubscribers.subscribe("sidebar");
    // The run context an automatic transcript follow-up registers in production.
    registerAgentRunContext(runId, { sessionKey, agentId: "main", verboseLevel: "off" });
    await h.emit(runId, "lifecycle", { phase: "start", startedAt: 1 }, { seq: 1 });
    await h.emit(
      runId,
      "lifecycle",
      { phase: "end", terminalReply: { disposition: "silent" } },
      { seq: 2 },
    );
    expect(h.changes().map(([event, payload]) => [event, payload.phase])).toEqual([
      ["sessions.changed", "start"],
      ["sessions.changed", "end"],
    ]);
  });

  it("does not prepare terminal session rows without receivers", async () => {
    const preparation = vi.spyOn(sessionEventRows, "withPreparedSessionEventRow");
    const persistence = createDeferred();
    persistGatewaySessionLifecycleEventMock.mockReturnValueOnce(persistence.promise);
    const h = createAgentEventTestHarness({
      resolveSessionKeyForRun: () => "session-unobserved",
      persistGatewaySessionLifecycleEventForEvent: persistGatewaySessionLifecycleEventMock,
    });
    onTestFinished(async () => {
      persistence.resolve();
      await h.handler.dispose();
      preparation.mockRestore();
    });

    await h.emit("run-unobserved", "lifecycle", { phase: "end", endedAt: 1_700 });
    expect(persistGatewaySessionLifecycleEventMock).toHaveBeenCalledTimes(1);
    persistence.resolve();
    await persistence.promise;
    expect(preparation).not.toHaveBeenCalled();
    expect(h.changes()).toEqual([]);
  });

  it("reserves the RPC abort terminal before synchronous lifecycle errors", async () => {
    const stopReason = "rpc";
    const h = createHarness();
    const runId = "run-abort-publication";
    const sessionKey = "session-abort-publication";
    const registration = registerRpcSourceForTest({
      runId,
      sessionKey,
      sessionId: "session-id",
    });
    registration.initializeTiming();
    const releaseClaim = await claimRpcSourceForTest(registration.entry, {
      executionStarted: false,
    });
    onTestFinished(releaseClaim);
    const unlisten = subscribeAgentEvents(h.handler);
    onTestFinished(unlisten);
    const observedPhases: unknown[] = [];
    onTestFinished(onAgentRuntimeEvent((event) => observedPhases.push(event.data.phase)));
    await withAgentRunLifecycleGeneration(getAgentEventLifecycleGeneration(), async () => {
      registerAgentRunContext(runId, { sessionKey, sessionId: "session-id" });
      h.register(runId, sessionKey, runId);
      registration.markExecutionStarted();
      emitRuntimeAgentEvent({
        runId,
        stream: "lifecycle",
        data: { phase: "start", startedAt: Date.now() },
      });
      await unlisten.drain();
      registration.controller.signal.addEventListener("abort", () => {
        emitRuntimeAgentEvent({
          runId,
          stream: "lifecycle",
          data: { phase: "error", aborted: true, stopReason: "aborted", executionSettled: true },
        });
        clearRegisteredAgentRunContext(runId);
      });
      expect(
        abortChatRunById(
          {
            ...h,
            removeChatRun: h.chatRunState.registry.remove,
          },
          { runId, stopReason },
        ),
      ).toEqual({ aborted: true });
      expect(observedPhases).toEqual(["start", "error", "end"]);
      for (const data of [
        { phase: "model", provider: null, model: null },
        { phase: "finishing" },
        { phase: "error", aborted: true, stopReason: "aborted", executionSettled: true },
      ]) {
        emitRuntimeAgentEvent({ runId, stream: "lifecycle", data });
      }
      await unlisten.drain();
    });
    expect(h.agent().map(([, event]) => event.data)).toEqual([
      expect.objectContaining({ phase: "start" }),
      expect.objectContaining({ phase: "end", status: "cancelled", aborted: true, stopReason }),
    ]);
    expect(h.agent().map(([, event]) => event.seq)).toEqual([1, 3]);
    expect(h.nodeAgent()).toHaveLength(2);
    expect(h.chat().filter(([, event]) => event.state === "aborted")).toHaveLength(1);
    expect(h.clearAgentRunContext).toHaveBeenCalledWith(runId);
    expect(persistGatewaySessionLifecycleEventMock.mock.calls.at(-1)?.[0].event.data).toMatchObject(
      {
        phase: "error",
        executionSettled: true,
      },
    );
  });

  it.each([false, true])(
    "suppresses every client lifecycle projection after the terminal (hidden=%s)",
    async (hidden) => {
      const h = createHarness();
      const runId = "run-single-projection";
      const sessionKey = "session-single-projection";
      h.sessionEventSubscribers.subscribe("session-observer");
      h.sessionMessageSubscribers.subscribe("message-observer", sessionKey);
      const unlisten = subscribeAgentEvents(h.handler);
      onTestFinished(unlisten);
      await withAgentRunLifecycleGeneration(getAgentEventLifecycleGeneration(), async () => {
        registerAgentRunContext(runId, { sessionKey, isControlUiVisible: !hidden });
        emitRuntimeAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
        await unlisten.drain();
        const changes = h.changes().length;
        expect(changes).toBe(1);
        for (const data of [{ phase: "end" }, { phase: "start", startedAt: 2 }]) {
          emitRuntimeAgentEvent({ runId, stream: "lifecycle", data });
          await unlisten.drain();
        }
        expect(h.changes()).toHaveLength(changes);
      });
      const agent = hidden ? h.targetedAgent() : h.agent();
      const chat = hidden ? h.targetedChat() : h.chat();
      expect(agent.map(([, event]) => event.data.phase)).toEqual(["end"]);
      expect(chat.map(([, event]) => event.state)).toEqual(["final"]);
      expect(persistGatewaySessionLifecycleEventMock).toHaveBeenCalledTimes(2);
      expect(h.clearAgentRunContext).toHaveBeenCalledTimes(2);
    },
  );
});
