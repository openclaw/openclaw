import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { handleSubagentsCommand } from "../../../auto-reply/reply/commands-subagents.js";
import { buildCommandTestParams } from "../../../auto-reply/reply/commands.test-harness.js";
import { getRuntimeConfig, type OpenClawConfig } from "../../../config/config.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/io.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.js";
import { callGateway } from "../../../gateway/call.js";
import { emitAgentEvent, onAgentEvent } from "../../../infra/agent-events.js";
import {
  emitTrustedDiagnosticEvent,
  onTrustedInternalDiagnosticEvent,
  runWithSubagentDiagnostics,
} from "../../../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
} from "../../../infra/diagnostic-trace-context.js";
import { captureSessionTarget } from "../../../sessions/session-controller.target.js";
import { describeWatchdogStop } from "../../../sessions/session-controller.watchdog-error.js";
import { matchesTranscriptEvent } from "../../../sessions/transcript-visible-record.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import "../spawn/subagent-spawn-model.mocks.shared.js";
import {
  createAcpToolLifecycleTracker,
  emitAcpLifecycleEnd,
  emitAcpLifecycleError,
  resolveAcpLifecycleEndFields,
} from "../../command/acp-lifecycle.js";
import {
  formatAgentInternalEventsForPrompt,
  type AgentInternalEvent,
} from "../../internal-events.js";
import { createAgentRunDirectAbortError } from "../../run-termination.js";
import { loadAgentRuntimePluginRegistryHandle } from "../../runtime-plugins.js";
import { createSessionsYieldTool } from "../../tools/sessions-yield-tool.js";
import { testing as deliveryTesting } from "../announce/subagent-announce-delivery.test-support.js";
import {
  announceTesting,
  outputTesting,
} from "../announce/subagent-announce-overrides.test-support.js";
import { maybeWakeRequesterAfterAllChildrenSettled } from "../announce/subagent-announce.requester-settle-wake.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import {
  createExternalRequesterSessionEntry,
  settleYieldedCliTurn,
  type LifecycleData,
  type SessionStoreEntry,
  type GatewayRequest,
} from "./subagent-registry.lifecycle-fixture.test-support.js";
import {
  createLifecycleAgentCallWaits,
  createLifecycleWaits,
} from "./subagent-registry.lifecycle-waits.test-support.js";
import { createRequesterWakeSessionFixture } from "./subagent-registry.requester-wake-session.test-support.js";
import * as mod from "./subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

const noop = () => {};
const REQUESTER = "agent:main:main";

let lifecycleHandler: Parameters<typeof onAgentEvent>[0] | undefined;
let agentCallGates = new Map<string, Promise<void>>();
let releaseAgentCallGate: (() => void) | undefined;
let agentCallWaits: ReturnType<typeof createLifecycleAgentCallWaits>;
let chatHistoryBySessionKey = new Map<string, Array<Record<string, unknown>>>();
let transcriptEventsBySessionKey = new Map<string, unknown[]>();
let sessionStore: Record<string, SessionStoreEntry> = {};
let sessionStorePath: string;

const callGatewayMock = vi.fn(async (request: GatewayRequest) => {
  const method = request.method;
  if (method === "agent.wait") {
    return { status: "pending" };
  }
  if (method === "chat.history") {
    const sessionKey = request.params?.sessionKey ?? "";
    return { messages: chatHistoryBySessionKey.get(sessionKey) ?? [] };
  }
  if (method === "agent") {
    agentCallWaits.notifyAgentCall();
    const sourceSessionKey = request.params?.inputProvenance?.sourceSessionKey;
    const gate = sourceSessionKey ? agentCallGates.get(sourceSessionKey) : undefined;
    if (gate) {
      await gate;
    }
    return {
      result: {
        payloads: [{ text: "completion delivered" }],
        deliveryStatus: { status: "sent", resultCount: 1 },
      },
    };
  }
  return {};
});
const onAgentEventMock = vi.mocked(onAgentEvent);
const loadConfigMock = vi.mocked(getRuntimeConfig);

vi.mock("../../../config/config.js", { spy: true });
vi.mock("../../../gateway/call.js", { spy: true });
vi.mock("../../../infra/agent-events.js", { spy: true });
// mock-isolation: Retry tests supply registry handles without discovering installed plugins.
vi.mock("../../runtime-plugins.js", async () => {
  const { createEmptyPluginRegistry } = await import("../../../plugins/registry-empty.js");
  const loadRegistry = vi.fn<
    typeof import("../../runtime-plugins.js").loadAgentRuntimePluginRegistryHandle
  >(() => createEmptyPluginRegistry());
  return {
    loadAgentRuntimePluginRegistryHandle: loadRegistry,
    loadAgentRuntimePluginRegistryHandleAsync: async (...args: Parameters<typeof loadRegistry>) =>
      loadRegistry(...args),
  };
});

vi.mock("../../../config/sessions.js", async () => ({
  ...(await import("../../../config/sessions/targets.js")),
  ...(await import("../../../config/sessions/main-session.js")),
  loadSessionStore: vi.fn(() => sessionStore),
  resolveAgentIdFromSessionKey: (key: string) => key.match(/^agent:([^:]+)/)?.[1] ?? "main",
  resolveSessionStorePathCore: () => sessionStorePath,
  resolveMainSessionKey: () => "agent:main:main",
  updateSessionStore: vi.fn(),
}));

vi.mock("../../../config/sessions/session-accessor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../config/sessions/session-accessor.js")>()),
  loadSessionEntry: (scope: { sessionKey: string }) => sessionStore[scope.sessionKey],
  listSessionEntriesReadOnly: () =>
    Object.entries(sessionStore).map(([sessionKey, entry]) => ({ sessionKey, entry })),
}));

vi.mock("../../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => null),
}));

vi.mock("../../../browser-lifecycle-cleanup.js", () => ({
  cleanupBrowserSessionsForLifecycleEnd: vi.fn(async () => {}),
}));

// mock-isolation: Registry fixtures supply requester depth without opening a session database.
vi.mock("../spawn/subagent-depth.js", () => ({
  getSubagentDepthFromSessionStore: () => 0,
  getSubagentDepthFromSessionStoreInWorker: async () => 0,
}));

let testState: OpenClawTestState;

beforeEach(async () => {
  testState = await createOpenClawTestState({ scenario: "minimal", applyEnv: true });
  sessionStorePath = testState.statePath("agents", "main", "sessions", "sessions.json");
  vi.stubEnv("OPENCLAW_TEST_FAST", "1");
  callGatewayMock.mockClear();
  vi.mocked(callGateway).mockImplementation(callGatewayMock as typeof callGateway);
  vi.mocked(loadAgentRuntimePluginRegistryHandle).mockReset();
  onAgentEventMock.mockClear().mockImplementation((handler) => {
    lifecycleHandler = handler;
    return noop;
  });
  const config: OpenClawConfig = {
    agents: { defaults: { subagents: { archiveAfterMinutes: 0 } } },
    session: { mainKey: "main", scope: "per-sender" },
  };
  setRuntimeConfigSnapshot(config);
  loadConfigMock.mockClear().mockReturnValue(config);
  agentCallGates = new Map();
  chatHistoryBySessionKey = new Map();
  transcriptEventsBySessionKey = new Map();
  sessionStore = {
    "agent:main:main": createExternalRequesterSessionEntry(),
  };
  await replaceSessionEntry(
    { storePath: sessionStorePath, sessionKey: REQUESTER },
    sessionStore[REQUESTER]!,
  );
  vi.useFakeTimers();
  agentCallWaits = createLifecycleAgentCallWaits(REQUESTER, () => getAgentCalls().length);
  const gatewayDeps = {
    callGateway: callGatewayMock as typeof import("../../../gateway/call.js").callGateway,
    getRuntimeConfig: loadConfigMock,
  };
  announceTesting.setDepsForTest(gatewayDeps);
  deliveryTesting.setDepsForTest({
    ...gatewayDeps,
    loadSessionEntry: ({ sessionKey }) => sessionStore[sessionKey],
    getRequesterSessionActivity: (requesterSessionKey, requester) => {
      const entry = sessionStore[requesterSessionKey];
      return {
        sessionId: entry?.sessionId,
        target: captureSessionTarget({
          storeScope: requester.storePath ?? sessionStorePath,
          sessionKey: requester.canonicalKey,
          agentId: requester.agentId,
          incarnation: entry?.sessionId,
        }),
        isActive: false,
      };
    },
  });
  outputTesting.setDepsForTest({
    ...gatewayDeps,
    findTranscriptEvent: async ({ sessionKey }, match) => {
      const events = sessionKey ? transcriptEventsBySessionKey.get(sessionKey) : undefined;
      const event = events?.findLast((candidate) => matchesTranscriptEvent(candidate, match));
      return event === undefined ? undefined : { event };
    },
    findSessionTranscriptArchiveEventReadOnly: async () => undefined,
    readSessionMessagesAsync: async ({ sessionKey }) =>
      chatHistoryBySessionKey.get(sessionKey ?? "") ?? [],
    readSubagentSessionEntry: (_storePath, sessionKey) => sessionStore[sessionKey],
    resolveSessionStorePathCore: () => sessionStorePath,
  });
});

afterEach(async () => {
  releaseAgentCallGate?.();
  releaseAgentCallGate = undefined;
  try {
    try {
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      await agentCallWaits.settle();
    }
  } finally {
    lifecycleHandler = undefined;
    deliveryTesting.setDepsForTest();
    outputTesting.setDepsForTest();
    announceTesting.setDepsForTest();
    await mod.resetSubagentRegistryForTests({ persist: false });
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await testState.cleanup();
    clearRuntimeConfigSnapshot();
  }
});

const { flushAsync, waitForRun, waitForDeliveredCleanup } = createLifecycleWaits(REQUESTER);

const waitForCalls = (count: number) => agentCallWaits.waitForAgentCallCount(count);
async function advanceAndFlush(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await flushAsync();
}

const { prepareChildSession, spawnVisibleChild } = createRequesterWakeSessionFixture({
  requesterSessionKey: REQUESTER,
  getSessionStore: () => sessionStore,
  getSessionStorePath: () => sessionStorePath,
});

async function prepareRun(
  suffix: string,
  text: string,
  requesterTurnRunId?: string,
  expectsCompletionMessage = true,
) {
  const runId = `run-${suffix}`;
  const childSessionKey = `agent:main:subagent:${suffix}`;
  const sessionEntry = await prepareChildSession(childSessionKey, `sess-${runId}`);
  await mod.registerSubagentRun({
    runId,
    requesterTurnRunId,
    childSessionKey,
    sessionEntry,
    childAgentId: "main",
    requesterSessionKey: REQUESTER,
    requesterAgentId: "main",
    requesterDisplayKey: "main",
    task: suffix,
    cleanup: "keep",
    expectsCompletionMessage,
  });
  setAssistantOutput(childSessionKey, text, runId);
  return { runId, childSessionKey };
}

function emitLifecycleEvent(runId: string, data: LifecycleData, options?: { sessionKey?: string }) {
  lifecycleHandler?.({
    stream: "lifecycle",
    runId,
    seq: 1,
    ts: Date.now(),
    sessionKey: options?.sessionKey,
    data,
  });
}

function endRun(runId: string, text: string, endedAt = Date.now()) {
  emitLifecycleEvent(runId, {
    phase: "end",
    endedAt,
    terminalReply: { disposition: "visible", text },
  });
}

const findRun = (runId: string) =>
  mod.listSubagentRunsForRequester(REQUESTER).find((run) => run.runId === runId);
const settleYieldedTurn = (
  requesterTurnRunId: string,
  acceptedSessionSpawns: Parameters<typeof settleYieldedCliTurn>[0]["acceptedSessionSpawns"],
) =>
  settleYieldedCliTurn({
    requesterSessionKey: REQUESTER,
    requesterSessionId: "sess-main",
    requesterTurnRunId,
    acceptedSessionSpawns,
  });
const markYielded = (requesterTurnRunId: string) =>
  mod.markRequesterTurnYielded({
    requesterSessionKey: REQUESTER,
    requesterTurnRunId,
  });

const firstOutcome = () => getAgentCalls()[0]?.params?.internalEvents?.[0];

function setAssistantOutput(sessionKey: string, text: string, runId: string) {
  const message = { role: "assistant", content: text, stopReason: "stop", __openclaw: { runId } };
  chatHistoryBySessionKey.set(sessionKey, [message]);
  const events = transcriptEventsBySessionKey.get(sessionKey) ?? [];
  events.push({ type: "message", message });
  transcriptEventsBySessionKey.set(sessionKey, events);
}

function getAgentCalls() {
  return (callGatewayMock.mock.calls as [GatewayRequest][])
    .map(([request]) => request)
    .filter((request): request is GatewayRequest => request.method === "agent");
}

function getRequesterWakeCalls() {
  return getAgentCalls().filter((request) =>
    request.params?.idempotencyKey?.startsWith("announce:requester-settle:"),
  );
}

async function expectSettledInfo(runId: string) {
  const info = await handleSubagentsCommand(
    buildCommandTestParams(`/subagents info ${runId}`, getRuntimeConfig()),
    true,
  );
  expect(info?.reply?.text).toContain("Completion handling: settled");
  expect(info?.reply?.text).not.toContain("User-facing reply:");
}

it("delivers a yielded visible child exactly once", async () => {
  const requesterTurnRunId = "run-requester-visible-yield";
  const runId = "run-visible-yield";
  const childSessionKey = "agent:main:dashboard:visible-yield";
  await spawnVisibleChild({ runId, childSessionKey, requesterTurnRunId });
  expect(findRun(runId)?.childSessionKey).toBe(childSessionKey);
  setAssistantOutput(childSessionKey, "visible dashboard child complete", runId);

  const onYield = vi.fn();
  const yieldTool = createSessionsYieldTool({
    sessionId: "sess-main",
    claimYield: async () =>
      (await mod.markRequesterTurnYielded({
        requesterSessionKey: REQUESTER,
        requesterAgentId: "main",
        requesterTurnRunId,
      })) > 0,
    onYield,
  });
  const yieldResult = await yieldTool.execute("yield-visible-child", {
    message: "Wait for the visible dashboard child",
  });
  expect(yieldResult.details).toEqual({ status: "yielded" });
  expect(onYield).toHaveBeenCalledExactlyOnceWith(
    "Wait for the visible dashboard child",
    undefined,
    undefined,
  );

  await settleYieldedTurn(requesterTurnRunId, [
    { runId, childSessionKey, expectsCompletionMessage: true },
  ]);
  const settled = findRun(runId);
  expect(settled).toMatchObject({
    execution: { status: "running" },
    requesterTurnRunId: undefined,
    requesterTurnYielded: undefined,
    requesterSettleWake: { batchRunIds: [runId], requesterYieldBatch: true },
  });
  expect(settled?.delivery?.lastError).not.toBe("completion_handoff_pending");
  expect(getAgentCalls()).toHaveLength(0);

  const endedAt = Date.now();
  const terminalResult = {
    phase: "end",
    endedAt,
    terminalReply: { disposition: "visible" as const, text: "visible dashboard child complete" },
  };
  emitLifecycleEvent(runId, terminalResult, { sessionKey: childSessionKey });
  await waitForCalls(1);
  await waitForDeliveredCleanup(runId);
  expect(getAgentCalls()).toHaveLength(1);
  expect(getRequesterWakeCalls()).toHaveLength(1);
  expect(getRequesterWakeCalls()[0]?.params).toMatchObject({
    sessionKey: REQUESTER,
    message: expect.stringContaining("visible final answer"),
  });
  await expectSettledInfo(runId);

  emitLifecycleEvent(runId, terminalResult, { sessionKey: childSessionKey });
  await advanceAndFlush(30_000);
  expect(getAgentCalls()).toHaveLength(1);
  expect(getRequesterWakeCalls()).toHaveLength(1);
});

it("does not replay a final delivered before requester yield", async () => {
  const requesterTurnRunId = "run-requester-already-delivered";
  const { runId, childSessionKey } = await prepareRun(
    "completed-before-yield",
    "child complete",
    requesterTurnRunId,
  );

  endRun(runId, "child complete");
  await waitForCalls(1);
  await waitForDeliveredCleanup(runId, { allowPendingRequesterSettleWake: true });

  const completed = findRun(runId);
  expect(completed?.delivery?.requesterVisibleFinal).toEqual({
    requesterTurnRunId,
    batchRunIds: [runId],
  });
  await expectSettledInfo(runId);
  expect(getAgentCalls()).toHaveLength(1);
  expect(await markYielded(requesterTurnRunId)).toBe(1);
  await settleYieldedTurn(requesterTurnRunId, [
    { runId, childSessionKey, expectsCompletionMessage: true },
  ]);

  await advanceAndFlush(30_000);
  expect(getAgentCalls()).toHaveLength(1);
  expect(getRequesterWakeCalls()).toHaveLength(0);
  const settled = mod.getSubagentRunByRunId(runId);
  expect(settled?.delivery?.requesterVisibleFinal).toBeUndefined();
  expect(settled?.requesterSettleWake).toBeUndefined();
});

it("settles a yielded batch after racing sibling deliveries", async () => {
  const requesterTurnRunId = "run-requester-yield-race";
  const { runId, childSessionKey: alphaSessionKey } = await prepareRun(
    "yield-alpha",
    "alpha complete",
    requesterTurnRunId,
  );
  const { childSessionKey: betaSessionKey } = await prepareRun(
    "yield-beta",
    "beta complete",
    requesterTurnRunId,
  );

  agentCallGates.set(
    betaSessionKey,
    new Promise<void>((resolve) => {
      releaseAgentCallGate = resolve;
    }),
  );

  endRun(runId, "alpha complete");
  await waitForCalls(1);
  await waitForDeliveredCleanup(runId, { allowPendingRequesterSettleWake: true });

  endRun("run-yield-beta", "beta complete", Date.now() + 1);
  await waitForCalls(2);
  const betaBeforeYield = expectDefined(findRun("run-yield-beta"), "beta run before yield");
  await mutateSubagentRuns([betaBeforeYield.runId], (rows) => {
    const current = expectDefined(rows.get(betaBeforeYield.runId), "beta delivery owner");
    const postimage = {
      ...current,
      delivery: { ...current.delivery, status: "in_progress" as const },
    };
    return { value: undefined, postimages: new Map([[current.runId, postimage]]) };
  });

  expect(await markYielded(requesterTurnRunId)).toBe(2);
  agentCallGates.delete(betaSessionKey);
  releaseAgentCallGate?.();
  await settleYieldedTurn(requesterTurnRunId, [
    { runId, childSessionKey: alphaSessionKey, expectsCompletionMessage: true },
    { runId: "run-yield-beta", childSessionKey: betaSessionKey, expectsCompletionMessage: true },
  ]);

  await waitForDeliveredCleanup(runId);

  const yieldedBatch = mod.listSubagentRunsForRequester(REQUESTER);
  expect(yieldedBatch.map(({ runId: id }) => id)).toEqual([runId, "run-yield-beta"]);
  for (const entry of yieldedBatch) {
    expect(entry.delivery).toMatchObject({ status: "delivered", disposition: "delivered" });
    expect(entry.requesterSettleWake?.rearmGeneration).toBeUndefined();
  }
  await waitForCalls(3);
  expect(getRequesterWakeCalls()).toHaveLength(1);

  await waitForDeliveredCleanup(runId);
  await waitForDeliveredCleanup("run-yield-beta");
  await expectSettledInfo(runId);
  await expectSettledInfo("run-yield-beta");

  expect(getRequesterWakeCalls()).toHaveLength(1);
  expect(getRequesterWakeCalls()[0]?.params).toMatchObject({
    idempotencyKey: expect.stringContaining(":yield-1"),
    message: expect.stringContaining("visible final answer"),
  });
  expect(
    mod
      .listSubagentRunsForRequester(REQUESTER)
      .filter((run) => run.runId === runId || run.runId === "run-yield-beta")
      .every((run) => run.requesterSettleWake === undefined),
  ).toBe(true);

  await advanceAndFlush(30_000);
  expect(getRequesterWakeCalls()).toHaveLength(1);
});

it("wakes a frozen live child only after registry completion", async () => {
  const requesterTurnRunId = "run-requester-live-child";
  const { runId, childSessionKey: liveChildSessionKey } = await prepareRun(
    "frozen-live-child",
    "live child complete",
    requesterTurnRunId,
  );

  expect(await markYielded(requesterTurnRunId)).toBe(1);
  expect(
    await mod.settleRequesterAfterSessionSpawns({
      requesterSessionKey: REQUESTER,
      requesterTurnRunId,
      requesterYielded: true,
      acceptedSessionSpawns: [{ runId, childSessionKey: liveChildSessionKey }],
    }),
  ).toBe(true);

  const liveChild = expectDefined(findRun(runId), "live child run");
  expect(
    await maybeWakeRequesterAfterAllChildrenSettled({
      isSourceCurrent: () => true,
      requesterSessionKey: REQUESTER,
      settledEntry: liveChild,
      transitionBatch: () => {
        throw new Error("A live child cannot transition requester delivery");
      },
      completeBatch: noop,
    }),
  ).toBe(false);
  await flushAsync();

  expect(getRequesterWakeCalls()).toHaveLength(0);
  expect(liveChild.execution.status).toBe("running");

  endRun(runId, "live child complete", Date.now() + 1);
  await waitForCalls(1);
  await waitForDeliveredCleanup(runId);

  expect(findRun(runId)?.execution).toMatchObject({
    status: "terminal",
    endedAt: expect.any(Number),
  });
  expect(getRequesterWakeCalls()).toHaveLength(1);
});

it.each(["transient-error", "terminal-error"] as const)(
  "waits for error grace or successful retry: %s",
  async (kind) => {
    const retried = kind === "transient-error";
    const text = retried ? "Final answer transient" : "fatal summary";
    const { runId } = await prepareRun(kind, text);
    const trace = createDiagnosticTraceContext();
    const dispatch = callGatewayMock.getMockImplementation()!;
    const observed = vi.fn();
    callGatewayMock.mockImplementation(async (request) => {
      if (request.method === "agent") {
        observed(getActiveDiagnosticTraceContext());
      }
      return dispatch(request);
    });
    onTestFinished(() => {
      callGatewayMock.mockImplementation(dispatch);
    });
    onTestFinished(onTrustedInternalDiagnosticEvent(noop));
    runWithSubagentDiagnostics(
      (id) => id === runId,
      () => {
        emitTrustedDiagnosticEvent({
          type: "run.completed",
          runId,
          trace,
          outcome: "error",
          durationMs: 1,
        });
        emitLifecycleEvent(runId, {
          phase: "error",
          error: retried ? "rate limit" : "fatal failure",
          endedAt: Date.now(),
        });
      },
    );
    await flushAsync();
    expect(getAgentCalls()).toHaveLength(0);
    if (retried) {
      await vi.advanceTimersByTimeAsync(14_999);
      expect(getAgentCalls()).toHaveLength(0);
      const restartedAt = Date.now();
      emitLifecycleEvent(runId, { phase: "start", startedAt: restartedAt });
      await waitForRun(
        runId,
        (run) => run.execution.status === "running" && run.execution.startedAt === restartedAt,
      );
      await vi.advanceTimersByTimeAsync(20_000);
      expect(getAgentCalls()).toHaveLength(0);
      const endedAt = Date.now();
      endRun(runId, text, endedAt);
      await waitForRun(
        runId,
        (run) =>
          run.execution.status === "terminal" &&
          run.execution.endedAt === endedAt &&
          run.execution.outcome?.status === "ok",
      );
    } else {
      await advanceAndFlush(15_000);
    }
    await waitForCalls(1);
    expect(firstOutcome()?.status).toBe(retried ? "ok" : "error");
    expect(observed).toHaveBeenCalledExactlyOnceWith(retried ? undefined : trace);
    if (!retried) {
      expect(firstOutcome()?.statusLabel).toContain("fatal failure");
    }
  },
);

it("caps frozen output at 100KB and retains it after keep cleanup", async () => {
  const { runId } = await prepareRun("capped", "x".repeat(120 * 1024), undefined, false);

  emitLifecycleEvent(runId, { phase: "end", endedAt: Date.now() });
  await flushAsync();
  await agentCallWaits.settle();

  const prepared = await mod.prepareSubagentRunsByRunIds([runId]);
  const retained = prepared.consume((runs) => runs.get(runId));
  expect(retained.ready).toBe(true);
  const run = expectDefined(retained.ready ? retained.value : undefined, "retained child run");
  expect(getAgentCalls()).toHaveLength(0);
  expect(run.runId).toBe(runId);
  expect(run.cleanupCompletedAt).toBeTypeOf("number");
  expect(typeof run.completion?.resultText).toBe("string");
  expect(run.completion?.resultText).toContain(
    "[truncated: frozen completion output exceeded 100KB",
  );
  expect(Buffer.byteLength(run.completion?.resultText ?? "", "utf8")).toBeLessThanOrEqual(
    100 * 1024,
  );
  expect(run.completion?.capturedAt).toBeTypeOf("number");
});

it("records a bare aborted end event as cancellation after retry grace", async () => {
  const { runId } = await prepareRun("aborted", "Partial output before cancellation");

  emitLifecycleEvent(runId, { phase: "end", aborted: true, endedAt: Date.now() });
  await flushAsync();

  expect(getAgentCalls()).toHaveLength(0);
  expect(findRun(runId)?.execution.status).toBe("running");

  let lastPublished: SubagentRunRecord | undefined;
  const stopRecording = subscribeSubagentRunChanges("projection", () => {
    lastPublished = structuredClone(mod.getSubagentRunByRunId(runId)) ?? lastPublished;
  });
  try {
    await advanceAndFlush(15_000);
    await agentCallWaits.settle();
  } finally {
    stopRecording();
  }

  expect(lastPublished).toMatchObject({
    endedReason: "subagent-killed",
    execution: { outcome: { status: "error", error: "subagent run terminated" } },
  });
  expect(getAgentCalls()).toHaveLength(1);
  expect(JSON.stringify(getAgentCalls()[0]?.params)).toContain(
    "ended without a result: 1 stopped, killed, or deleted before finishing",
  );
});

const STALL_TEXT = "the agent made no progress, so OpenClaw stopped it";
const STOPPED_TEXT = "ended without a result: 1 stopped, killed, or deleted before finishing";

it.each([
  {
    name: "stall",
    reason: () => describeWatchdogStop([], undefined, undefined, false),
    status: `${STOPPED_TEXT} (stall): ${STALL_TEXT}`,
  },
  {
    name: "stall-backend-error",
    reason: () => describeWatchdogStop([], undefined, undefined, false),
    failure: new Error("backend rejected the stop"),
    status: `${STOPPED_TEXT} (stall-backend-error): ${STALL_TEXT}`,
  },
  {
    name: "stall-".padEnd(600, "x"),
    reason: () => describeWatchdogStop([], undefined, undefined, false),
    status: `${STOPPED_TEXT} (${"stall-".padEnd(300, "x")}): ${STALL_TEXT}`,
  },
  {
    name: "closed-backend",
    reason: () =>
      describeWatchdogStop(
        [],
        { state: "closed", durationMs: 1 } as Parameters<typeof describeWatchdogStop>[1],
        undefined,
        false,
      ),
    status: `${STOPPED_TEXT} (closed-backend)`,
  },
  {
    name: "user-stop",
    reason: () => createAgentRunDirectAbortError("user-stop"),
    status: `${STOPPED_TEXT} (user-stop)`,
  },
  {
    name: "timeout",
    reason: () => new DOMException("deadline", "TimeoutError"),
    status: "timed out",
  },
] as {
  name: string;
  reason: () => Error;
  failure?: Error;
  status: string;
}[])("tells the parent how an ACP run ended: $name", async ({ name, reason, failure, status }) => {
  const { runId, childSessionKey } = await prepareRun(name, "Partial output");
  const controller = new AbortController();
  controller.abort(reason());
  vi.mocked(emitAgentEvent).mockImplementationOnce((event) => {
    lifecycleHandler?.({ ...event, seq: 1, ts: Date.now() } as Parameters<
      NonNullable<typeof lifecycleHandler>
    >[0]);
  });
  const context = {
    runId,
    sessionKey: childSessionKey,
    toolTracker: createAcpToolLifecycleTracker(),
  };
  if (failure) {
    emitAcpLifecycleError({ ...context, error: failure, abortSignal: controller.signal });
  } else {
    emitAcpLifecycleEnd({ ...context, endFields: resolveAcpLifecycleEndFields(controller.signal) });
  }
  await advanceAndFlush(30_000);
  await waitForCalls(1);
  expect(firstOutcome()?.statusLabel).toBe(status);
  const parentParams = getAgentCalls()[0]?.params;
  expect(JSON.stringify(parentParams)).not.toContain("backend rejected the stop");
  expect(
    formatAgentInternalEventsForPrompt(parentParams?.internalEvents as AgentInternalEvent[]),
  ).toContain(status);
  expect(getAgentCalls()).toHaveLength(1);
});

it.each([
  { first: "old", second: "new", restart: false },
  { first: "new", second: "old", restart: false },
  { first: "old", second: "old", restart: false },
  { first: "old", second: "old", restart: true },
  { first: "old", second: "new", restart: true },
  { first: "new", second: "old", restart: true },
] as const)(
  "tells the parent once when a stall is reported as $first, then as $second (restart: $restart)",
  async ({ first, second, restart }) => {
    const suffix = `stall-${first}-${second}-${restart}`;
    const { runId, childSessionKey } = await prepareRun(suffix, "Partial");
    agentCallGates.set(
      childSessionKey,
      new Promise<void>((resolve) => {
        releaseAgentCallGate = resolve;
      }),
    );
    const endedAt = Date.now();
    const report = (text: "old" | "new", at: number) =>
      emitLifecycleEvent(
        runId,
        {
          phase: "end",
          aborted: true,
          stopReason: "aborted",
          endedAt: at,
          ...(text === "new" ? { error: STALL_TEXT } : {}),
        },
        { sessionKey: childSessionKey },
      );
    report(first, endedAt);
    await waitForCalls(1);
    if (restart) {
      lifecycleHandler = undefined;
      await mod.resetSubagentRegistryForTests({ persist: false });
      await mod.initSubagentRegistry();
      await mod.activateSubagentRegistry(() => ({}) as never);
      await flushAsync();
      expect(lifecycleHandler).toBeDefined();
    }
    expect(findRun(runId)).toMatchObject({
      endedReason: "subagent-killed",
      execution: { status: "terminal", endedAt },
    });
    for (const at of [endedAt - 1, endedAt, endedAt + 1_000]) {
      report(second, at);
      await advanceAndFlush(1_000);
    }
    agentCallGates.delete(childSessionKey);
    releaseAgentCallGate?.();
    await agentCallWaits.settle();
    await advanceAndFlush(30 * 60_000);
    expect(findRun(runId)?.delivery?.status).toBe(restart ? "pending" : undefined);
    expect(getAgentCalls()).toHaveLength(1);
  },
);

it.each([false, true])("settles provider timeout (recovered: %s)", async (recovered) => {
  const text = recovered ? "Final answer after recovery" : "Partial output before provider timeout";
  const { runId } = await prepareRun(recovered ? "timeout-cancel" : "provider-timeout", text);
  emitLifecycleEvent(runId, {
    phase: "end",
    aborted: true,
    status: "timeout",
    timeoutPhase: "provider",
    providerStarted: true,
    endedAt: Date.now(),
    ...(!recovered ? { stopReason: "restart", error: "provider timed out" } : {}),
  });
  await flushAsync();
  expect(getAgentCalls()).toHaveLength(0);
  if (recovered) {
    endRun(runId, text);
    await flushAsync();
  } else {
    await advanceAndFlush(30_000);
  }
  await waitForCalls(1);
  expect(firstOutcome()?.status).toBe(recovered ? "ok" : "timeout");
  if (!recovered) {
    expect(findRun(runId)?.execution.outcome?.status).toBe("timeout");
    return;
  }
  await waitForDeliveredCleanup(runId);
  await advanceAndFlush(30_000);
  expect(
    getAgentCalls().filter((request) => request.params?.idempotencyKey?.startsWith("announce:v1:")),
  ).toHaveLength(1);
  expect(getRequesterWakeCalls()).toHaveLength(0);
});
