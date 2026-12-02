import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getRuntimeConfig } from "../config/io.js";
import {
  emitAgentEvent,
  getAgentEventLifecycleGeneration,
  resetAgentEventsForTest,
  withAgentRunLifecycleGeneration,
} from "../infra/agent-events.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";
import { subscribeAgentEvents } from "./server-chat.agent-events.test-helpers.js";
import { createSessionRowProjectionFixture } from "./session-row-projection.test-support.js";

const sessionFixture = vi.hoisted(() => ({ updatedAt: 50 }));

// mock-isolation: Session owners are synthetic; the fixture must not load operator configuration.
vi.mock("../config/io.js", () => ({
  getRuntimeConfig: () => ({ agents: { entries: { main: {}, delivery: {} } } }),
}));

beforeEach(() => {
  resetAgentEventsForTest();
  sessionFixture.updatedAt = 50;
});

afterEach(() => {
  vi.useRealTimers();
});

async function withReceiver(
  runId: string,
  context: Parameters<typeof registerAgentRunContext>[1],
  toolCallId = "finished",
) {
  const entry = {
    sessionId: "session",
    verboseLevel: "off" as const,
    updatedAt: sessionFixture.updatedAt,
  };
  const projection = createSessionRowProjectionFixture({
    cfg: getRuntimeConfig(),
    agentId: "delivery",
    store: { global: entry, "agent:delivery:late": entry },
  });
  const h = createAgentEventTestHarness({
    resolveSessionKeyForRun: () => {
      throw new Error("Event lost its producer route");
    },
    getSessionRowProjection: () => projection,
  });
  h.clearAgentRunContext.mockImplementation(clearAgentRunContext);
  h.sessionMessageSubscribers.subscribe("selected", "agent:delivery:late");
  const unsubscribe = subscribeAgentEvents(h.handler);
  try {
    withAgentRunLifecycleGeneration(getAgentEventLifecycleGeneration(), () => {
      registerAgentRunContext(runId, {
        agentId: "delivery",
        verboseLevel: "full",
        registeredAt: 100,
        ...context,
      });
      clearAgentRunContext(runId);
      emitAgentEvent({
        runId,
        stream: "tool",
        data: { phase: "result", name: "read", toolCallId, result: { value: "retained" } },
      });
    });
  } finally {
    try {
      await unsubscribe();
    } finally {
      await h.handler.dispose();
      projection.dispose();
    }
  }
  return h;
}

it("preserves tool results for hidden session subscribers after cleanup", async () => {
  const receiver = await withReceiver("late", {
    sessionKey: "agent:delivery:late",
    sessionId: "session",
    isControlUiVisible: false,
    projectSessionMessages: true,
  });
  const delivered = receiver.broadcastToConnIds.mock.calls.filter(([name]) => name === "agent");
  expect(delivered).toHaveLength(1);
  expect(receiver.broadcast).not.toHaveBeenCalled();
});

it("preserves run verbosity until a newer session preference replaces it", async () => {
  const receiver = await withReceiver("verbose", {
    sessionKey: "agent:delivery:late",
    sessionId: "session",
  });
  const delivered = receiver.nodeSendToSession.mock.calls.filter(([, name]) => name === "agent");
  expect(delivered).toHaveLength(1);
  expect(delivered[0]?.[2]).toMatchObject({ data: { result: { value: "retained" } } });
});

it("uses the selected agent for newer global-session verbosity", async () => {
  sessionFixture.updatedAt = 200;
  const receiver = await withReceiver("global-run", { sessionKey: "global" }, "late");
  expect(receiver.nodeSendToSession.mock.calls.filter(([, name]) => name === "agent")).toEqual([]);
});

it("ignores exec_audit events without broadcasting, flushing deltas, or triggering seq gaps", async () => {
  vi.useFakeTimers();
  const h = createAgentEventTestHarness();
  h.registerNamed("exec-audit");
  await h.emit("run-exec-audit", "assistant", { text: "A", delta: "A" }, { seq: 1 });
  await h.emit("run-exec-audit", "assistant", { text: "AB", delta: "B" }, { seq: 2 });
  const nodeBefore = h.nodeAgent().length;
  await h.emit(
    "run-exec-audit",
    "exec_audit",
    { phase: "attempt_started", name: "exec", toolCallId: "call-1", attemptId: "att-1" },
    { seq: 3 },
  );
  expect(h.agent()).toHaveLength(1);
  expect(h.nodeAgent()).toHaveLength(nodeBefore);
  expect(JSON.stringify(h.inFlight("run-exec-audit"))).not.toContain("exec_audit");
  await h.emit("run-exec-audit", "assistant", { text: "ABC", delta: "C" }, { seq: 4 });
  await vi.runAllTimersAsync();
  const streams = h.agent().map(([, payload]) => (payload as { stream?: string }).stream);
  expect(streams).not.toContain("exec_audit");
  expect(streams).not.toContain("error");
  await h.handler.dispose();
  h.chatRunState.clear();
});
