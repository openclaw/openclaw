import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { handleSubagentsCommand } from "../../../auto-reply/reply/commands-subagents.js";
import { buildCommandTestParams } from "../../../auto-reply/reply/commands.test-harness.js";
import { getRuntimeConfig, type OpenClawConfig } from "../../../config/config.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/io.js";
import {
  loadExactSessionEntryReadOnly,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import { readDescendantSubagentFallbackReply } from "../../../cron/isolated-agent/subagent-followup.js";
import { callGateway } from "../../../gateway/call.js";
import { persistGatewaySessionLifecycleEvent } from "../../../gateway/session-lifecycle-state.js";
import { prepareRestartCompletionCustody } from "../../../gateway/session-restart-resume-custody.js";
import { resumeMarkedSessions } from "../../../gateway/session-restart-resume.js";
import { emitAgentEvent, onAgentEvent } from "../../../infra/agent-events.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../../../infra/agent-run-registry.js";
import {
  emitTrustedDiagnosticEvent,
  onTrustedInternalDiagnosticEvent,
  runWithSubagentDiagnostics,
} from "../../../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../../infra/diagnostic-trace-context.js";
import { bindGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { describeWatchdogStop } from "../../../sessions/session-controller.watchdog-error.js";
import { matchesTranscriptEvent } from "../../../sessions/transcript-visible-record.js";
import { wakeForOwed } from "../../../sessions/wake.js";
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
import { createRequesterYieldCallback } from "../../openclaw-tools.requester-yield.js";
import { createAgentRunDirectAbortError } from "../../run-termination.js";
import { loadAgentRuntimePluginRegistryHandle } from "../../runtime-plugins.js";
import { createSubagentRunParams } from "../../subagent-test-fixtures.test-helpers.js";
import { createSessionsYieldTool } from "../../tools/sessions-yield-tool.js";
import { outputTesting } from "../announce/subagent-announce-overrides.test-support.js";
import { PROVISIONAL_KILL_RECONCILIATION_MS } from "./subagent-registry-helpers.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import { resolveSubagentYieldWaitSource } from "./subagent-registry-read.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import {
  createExternalRequesterSessionEntry,
  settleYieldedCliTurn,
  type LifecycleData,
  type SessionStoreEntry,
  type GatewayRequest,
} from "./subagent-registry.lifecycle-fixture.test-support.js";
import {
  createLifecycleWaits,
  createParentWakeWaits,
} from "./subagent-registry.lifecycle-waits.test-support.js";
import {
  createGatewayContext,
  createRequesterWakeSessionFixture,
} from "./subagent-registry.requester-wake-session.test-support.js";
import * as mod from "./subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import * as requesterTurnLiveness from "./subagent-requester-turn-liveness.js";

const noop = () => {};
const REQUESTER = "agent:main:main";

let lifecycleHandler: Parameters<typeof onAgentEvent>[0] | undefined;
type ParentWake = {
  id: string;
  to: string;
  text: string;
  resumesRunId?: string;
  trace?: DiagnosticTraceContext;
};
let parentWakes: ParentWake[] = [];
let heldTurns = new Map<string, ReturnType<typeof createDeferred<void>>>();
let wakeWaits: ReturnType<typeof createParentWakeWaits>;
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
  return {};
});
const onAgentEventMock = vi.mocked(onAgentEvent);
const loadConfigMock = vi.mocked(getRuntimeConfig);

vi.mock("../../../config/config.js", { spy: true });
vi.mock("../../../gateway/call.js", { spy: true });
vi.mock("../../../infra/agent-events.js", { spy: true });
vi.mock("../../../sessions/wake.js", { spy: true });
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
  parentWakes = [];
  heldTurns = new Map();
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
  wakeWaits = createParentWakeWaits(() => parentWakes.length);
  vi.mocked(wakeForOwed).mockImplementation(({ owed, options, diagnosticTrace }) => {
    const wake: ParentWake = {
      id: owed.id,
      to: owed.to.sessionKey,
      text: owed.text,
      trace: diagnosticTrace,
    };
    parentWakes.push(wake);
    wakeWaits.notifyWake();
    const readByParent = async () => {
      await heldTurns.get(owed.id)?.promise;
      wake.resumesRunId = options?.resumesRunId;
      await options?.onAdopted?.();
      return true;
    };
    return { withdraw: () => false, settled: readByParent() };
  });
  const gatewayDeps = {
    callGateway: callGatewayMock as typeof import("../../../gateway/call.js").callGateway,
    getRuntimeConfig: loadConfigMock,
  };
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
  heldTurns.forEach((turn) => turn.resolve());
  try {
    try {
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      await wakeWaits.settle();
    }
  } finally {
    lifecycleHandler = undefined;
    outputTesting.setDepsForTest();
    await mod.resetSubagentRegistryForTests({ persist: false });
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await testState.cleanup();
    clearRuntimeConfigSnapshot();
  }
});

const { flushAsync, waitForRun, waitForDeliveredCleanup } = createLifecycleWaits(REQUESTER);

const waitForWakes = (count: number) => wakeWaits.waitForWakeCount(count);
const flushOwnedWork = () => wakeWaits.flushOwnedWork();
const resultId = (runId: string) => `subagent:${runId}`;
const holdParentTurn = (runId: string) => heldTurns.set(resultId(runId), createDeferred());
const endParentTurn = (runId: string) => {
  heldTurns.get(resultId(runId))?.resolve();
  heldTurns.delete(resultId(runId));
};
const resultsFor = (sessionKey: string) =>
  parentWakes.filter(({ id, to }) => to === sessionKey && !id.endsWith(":paused"));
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

function setAssistantOutput(sessionKey: string, text: string, runId: string) {
  const message = { role: "assistant", content: text, stopReason: "stop", __openclaw: { runId } };
  chatHistoryBySessionKey.set(sessionKey, [message]);
  const events = transcriptEventsBySessionKey.get(sessionKey) ?? [];
  events.push({ type: "message", message });
  transcriptEventsBySessionKey.set(sessionKey, events);
}

const visibleChild = (name: string) => ({
  runId: `run-${name}`,
  childSessionKey: `agent:main:subagent:${name}`,
  expectsCompletionMessage: true,
});

async function activateRegistry(context = createGatewayContext()) {
  await mod.initSubagentRegistry();
  await mod.activateSubagentRegistry(() => context);
  return context;
}

async function restartRegistry(context = createGatewayContext()) {
  lifecycleHandler = undefined;
  await mod.resetSubagentRegistryForTests({ persist: false });
  await activateRegistry(context);
  await flushAsync();
}

async function restartGateway() {
  const context = createGatewayContext();
  await restartRegistry(context);
  prepareRestartCompletionCustody(
    { context, signal: new AbortController().signal },
    {
      target: { agentId: "main", physicalAgentId: "main", storePath: sessionStorePath },
      entries: [{ sessionKey: REQUESTER, entry: sessionStore[REQUESTER]! }],
    },
  ).resume();
}

async function yieldParent(
  requesterTurnRunId: string,
  children: ReturnType<typeof visibleChild>[],
) {
  expect(await markYielded(requesterTurnRunId)).toBeGreaterThan(0);
  await settleYieldedTurn(requesterTurnRunId, children);
}

const pauseRun = (runId: string, sessionKey: string) =>
  lifecycleHandler!({
    stream: "lifecycle",
    runId,
    seq: 1,
    ts: Date.now(),
    sessionKey,
    data: { phase: "end", endedAt: Date.now(), yielded: true },
  });

async function sweep() {
  await mod.testing.sweepOnceForTests();
  await flushOwnedWork();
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
    requesterTurnRunId,
    requesterTurnYielded: true,
  });
  expect(parentWakes).toEqual([]);

  const endedAt = Date.now();
  const terminalResult = {
    phase: "end",
    endedAt,
    terminalReply: { disposition: "visible" as const, text: "visible dashboard child complete" },
  };
  emitLifecycleEvent(runId, terminalResult, { sessionKey: childSessionKey });
  await waitForWakes(1);
  await waitForDeliveredCleanup(runId);
  expect(parentWakes).toEqual([
    {
      id: resultId(runId),
      to: REQUESTER,
      text: expect.stringContaining("visible dashboard child complete"),
      resumesRunId: requesterTurnRunId,
    },
  ]);
  await expectSettledInfo(runId);

  emitLifecycleEvent(runId, terminalResult, { sessionKey: childSessionKey });
  await advanceAndFlush(30_000);
  expect(parentWakes).toHaveLength(1);
});

it("does not replay a final delivered before requester yield", async () => {
  const requesterTurnRunId = "run-requester-already-delivered";
  const { runId, childSessionKey } = await prepareRun(
    "completed-before-yield",
    "child complete",
    requesterTurnRunId,
  );

  endRun(runId, "child complete");
  await waitForWakes(1);
  await waitForDeliveredCleanup(runId);

  await expectSettledInfo(runId);
  expect(await markYielded(requesterTurnRunId)).toBe(1);
  await settleYieldedTurn(requesterTurnRunId, [
    { runId, childSessionKey, expectsCompletionMessage: true },
  ]);

  await advanceAndFlush(30_000);
  expect(parentWakes).toHaveLength(1);
  expect(parentWakes[0]?.resumesRunId).toBeUndefined();
});

it("reports racing siblings once each and lets the last one continue the yielded turn", async () => {
  const requesterTurnRunId = "run-requester-yield-race";
  const alpha = await prepareRun("yield-alpha", "alpha complete", requesterTurnRunId);
  const beta = await prepareRun("yield-beta", "beta complete", requesterTurnRunId);
  holdParentTurn(beta.runId);

  endRun(alpha.runId, "alpha complete");
  await waitForWakes(1);
  await waitForDeliveredCleanup(alpha.runId);
  endRun(beta.runId, "beta complete", Date.now() + 1);
  await waitForWakes(2);

  expect(await markYielded(requesterTurnRunId)).toBe(2);
  await settleYieldedTurn(
    requesterTurnRunId,
    [alpha, beta].map(({ runId, childSessionKey }) => ({
      runId,
      childSessionKey,
      expectsCompletionMessage: true,
    })),
  );
  endParentTurn(beta.runId);
  await waitForDeliveredCleanup(beta.runId);
  await advanceAndFlush(30_000);

  expect(parentWakes).toEqual([
    expect.objectContaining({
      id: resultId(alpha.runId),
      text: expect.stringContaining("alpha complete"),
      resumesRunId: undefined,
    }),
    expect.objectContaining({
      id: resultId(beta.runId),
      text: expect.stringContaining("beta complete"),
      resumesRunId: requesterTurnRunId,
    }),
  ]);
});

it.each(["transient-error", "terminal-error"] as const)(
  "waits for error grace or successful retry: %s",
  async (kind) => {
    const retried = kind === "transient-error";
    const text = retried ? "Final answer transient" : "fatal summary";
    const { runId } = await prepareRun(kind, text);
    const trace = createDiagnosticTraceContext();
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
    expect(parentWakes).toHaveLength(0);
    if (retried) {
      await vi.advanceTimersByTimeAsync(14_999);
      expect(parentWakes).toHaveLength(0);
      const restartedAt = Date.now();
      emitLifecycleEvent(runId, { phase: "start", startedAt: restartedAt });
      await waitForRun(
        runId,
        (run) => run.execution.status === "running" && run.execution.startedAt === restartedAt,
      );
      await vi.advanceTimersByTimeAsync(20_000);
      expect(parentWakes).toHaveLength(0);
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
    await waitForWakes(1);
    expect(parentWakes[0]?.text).toContain(
      retried ? "status: completed" : "status: error: fatal failure",
    );
    expect(parentWakes[0]?.trace).toEqual(retried ? undefined : trace);
  },
);

it("caps frozen output at 100KB and retains it after keep cleanup", async () => {
  const { runId } = await prepareRun("capped", "x".repeat(120 * 1024), undefined, false);

  emitLifecycleEvent(runId, { phase: "end", endedAt: Date.now() });
  await flushAsync();
  await wakeWaits.settle();

  const prepared = await mod.prepareSubagentRunsByRunIds([runId]);
  const retained = prepared.consume((runs) => runs.get(runId));
  expect(retained.ready).toBe(true);
  const run = expectDefined(retained.ready ? retained.value : undefined, "retained child run");
  expect(parentWakes).toHaveLength(0);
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

  expect(parentWakes).toHaveLength(0);
  expect(findRun(runId)?.execution.status).toBe("running");

  let lastPublished: SubagentRunRecord | undefined;
  const stopRecording = subscribeSubagentRunChanges("projection", () => {
    lastPublished = structuredClone(mod.getSubagentRunByRunId(runId)) ?? lastPublished;
  });
  try {
    await advanceAndFlush(15_000);
    await wakeWaits.settle();
  } finally {
    stopRecording();
  }

  expect(lastPublished).toMatchObject({
    endedReason: "subagent-killed",
    execution: { outcome: { status: "error", error: "subagent run terminated" } },
  });
  expect(parentWakes).toHaveLength(1);
  expect(parentWakes[0]?.text).toContain("status: killed: subagent run terminated");
});

const STALL_TEXT = "the agent made no progress, so OpenClaw stopped it";

it.each([
  {
    name: "stall",
    reason: () => describeWatchdogStop([], undefined, undefined, false),
    status: `status: killed: ${STALL_TEXT}`,
  },
  {
    name: "stall-backend-error",
    reason: () => describeWatchdogStop([], undefined, undefined, false),
    failure: new Error("backend rejected the stop"),
    status: `status: killed: ${STALL_TEXT}`,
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
    status: "status: killed",
  },
  {
    name: "user-stop",
    reason: () => createAgentRunDirectAbortError("user-stop"),
    status: "status: killed",
  },
  {
    name: "timeout",
    reason: () => new DOMException("deadline", "TimeoutError"),
    status: "status: timeout",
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
  await waitForWakes(1);
  expect(parentWakes).toHaveLength(1);
  expect(parentWakes[0]?.text).toContain(status);
  expect(parentWakes[0]?.text).not.toContain("backend rejected the stop");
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
    holdParentTurn(runId);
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
    await waitForWakes(1);
    if (restart) {
      await restartGateway();
      await waitForWakes(2);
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
    endParentTurn(runId);
    await wakeWaits.settle();
    await advanceAndFlush(30 * 60_000);
    expect(findRun(runId)).toBeUndefined();
    expect(new Set(parentWakes.map(({ id }) => id))).toEqual(new Set([resultId(runId)]));
    expect(parentWakes).toHaveLength(restart ? 2 : 1);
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
  await flushOwnedWork();
  expect(parentWakes).toHaveLength(0);
  if (recovered) {
    endRun(runId, text);
    await flushAsync();
  } else {
    await advanceAndFlush(30_000);
  }
  await waitForWakes(1);
  expect(parentWakes[0]?.text).toContain(recovered ? "status: completed" : "status: timeout");
  if (!recovered) {
    expect(findRun(runId)?.execution.outcome?.status).toBe("timeout");
    return;
  }
  await waitForDeliveredCleanup(runId);
  await advanceAndFlush(30_000);
  expect(parentWakes).toHaveLength(1);
});

it.each([
  { archiveAfterMinutes: 1, retiredAfterMs: 60_000, restart: false },
  { archiveAfterMinutes: 0, retiredAfterMs: 5 * 60_000 + 1, restart: true },
])(
  "keeps a cron run's finished delete-cleanup child readable without a wake (archive=$archiveAfterMinutes, restart=$restart)",
  async ({ archiveAfterMinutes, retiredAfterMs, restart }) => {
    const cronRunSessionKey = "agent:main:cron:job-spawn-only:run:sess-cron";
    const child = visibleChild("cron-child");
    const cfg = loadConfigMock();
    loadConfigMock.mockReturnValue({
      ...cfg,
      agents: { defaults: { subagents: { archiveAfterMinutes } } },
    });
    sessionStore[cronRunSessionKey] = { sessionId: "sess-cron", updatedAt: 1 };
    await replaceSessionEntry(
      { storePath: sessionStorePath, sessionKey: cronRunSessionKey },
      sessionStore[cronRunSessionKey],
    );
    const context = await activateRegistry();
    await mod.registerSubagentRun(
      createSubagentRunParams({
        ...child,
        sessionEntry: await prepareChildSession(child.childSessionKey, "sess-cron-child"),
        requesterSessionKey: cronRunSessionKey,
        requesterDisplayKey: "cron",
        cleanup: "delete",
      }),
    );

    endRun(child.runId, "CRON CHILD ANSWER");
    await flushOwnedWork();
    expect(mod.getSubagentRunByRunId(child.runId)?.delivery?.status).toBe("delivered");
    if (restart) {
      await restartRegistry(context);
      await flushOwnedWork();
    }

    await expect(
      readDescendantSubagentFallbackReply({ sessionKey: cronRunSessionKey, runStartedAt: 0 }),
    ).resolves.toBe("CRON CHILD ANSWER");

    await vi.advanceTimersByTimeAsync(retiredAfterMs);
    await flushOwnedWork();
    await sweep();
    expect(mod.getSubagentRunByRunId(child.runId)).toBeUndefined();
    expect(parentWakes).toEqual([]);
  },
);

it.each(["after", "before"] as const)(
  "wakes a yielded requester with a result that finished %s the yield while its sibling is paused",
  async (finished) => {
    await activateRegistry();
    const requesterTurnRunId = "requester-yield";
    const done = visibleChild("done");
    const slow = visibleChild("slow");
    await spawnVisibleChild({ ...slow, requesterTurnRunId });
    const turnEnd = createDeferred();
    if (finished === "after") {
      await spawnVisibleChild({ ...done, requesterTurnRunId });
    } else {
      const liveTurn = vi
        .spyOn(requesterTurnLiveness, "requesterTurnEnd")
        .mockImplementation(() => turnEnd.promise);
      onTestFinished(() => liveTurn.mockRestore());
      await mod.registerSubagentRun(
        createSubagentRunParams({
          ...done,
          sessionEntry: await prepareChildSession(done.childSessionKey, "sess-run-done"),
          requesterSessionKey: REQUESTER,
          requesterAgentId: "main",
          requesterTurnRunId,
          completionTarget: "parent",
        }),
      );
      endRun(done.runId, "done findings");
      await waitForRun(done.runId, (run) => run.execution.status === "terminal");
      await flushAsync();
      expect(parentWakes).toEqual([]);
    }
    await yieldParent(requesterTurnRunId, [done, slow]);
    pauseRun(slow.runId, slow.childSessionKey);
    await waitForRun(slow.runId, (run) => run.pauseReason === "sessions_yield");
    if (finished === "after") {
      endRun(done.runId, "done findings");
    }
    turnEnd.resolve();
    await waitForDeliveredCleanup(done.runId);
    expect(resultsFor(REQUESTER)).toEqual([
      expect.objectContaining({
        id: resultId(done.runId),
        text: expect.stringContaining("done findings"),
        resumesRunId: undefined,
      }),
    ]);

    const resumeRunId = "run-slow-resume";
    expect(
      await mod.adoptPausedSubagentRunForFollowUp({
        childSessionKey: slow.childSessionKey,
        runId: resumeRunId,
        task: "background command finished",
      }),
    ).toBe(true);
    endRun(resumeRunId, "slow findings");
    await waitForDeliveredCleanup(resumeRunId);
    await sweep();
    expect(resultsFor(REQUESTER)).toHaveLength(2);
    const last = resultsFor(REQUESTER)[1];
    expect(last).toMatchObject({
      id: resultId(resumeRunId),
      text: expect.stringContaining("slow findings"),
      resumesRunId: requesterTurnRunId,
    });
    expect(last?.text).not.toContain("done findings");
  },
);

it.each(["before", "after"] as const)(
  "delivers a hidden child's result once when it finished %s its yielded requester failed",
  async (finished) => {
    await activateRegistry();
    const requesterTurnRunId = "requester-failed";
    const hidden = visibleChild("hidden");
    const turnEnd = createDeferred();
    const liveTurn = vi
      .spyOn(requesterTurnLiveness, "requesterTurnEnd")
      .mockImplementation(() => turnEnd.promise);
    onTestFinished(() => liveTurn.mockRestore());
    await mod.registerSubagentRun(
      createSubagentRunParams({
        ...hidden,
        sessionEntry: await prepareChildSession(hidden.childSessionKey, "sess-run-hidden"),
        requesterSessionKey: REQUESTER,
        requesterAgentId: "main",
        requesterTurnRunId,
        completionTarget: "parent",
      }),
    );
    expect(await markYielded(requesterTurnRunId)).toBe(1);
    if (finished === "after") {
      turnEnd.resolve();
    }
    endRun(hidden.runId, "hidden findings");
    await waitForRun(hidden.runId, (run) => run.execution.status === "terminal");
    await flushAsync();
    if (finished === "before") {
      expect(parentWakes).toEqual([]);
      turnEnd.resolve();
    }
    await waitForDeliveredCleanup(hidden.runId);
    await sweep();
    await sweep();
    expect(resultsFor(REQUESTER)).toEqual([
      expect.objectContaining({
        id: resultId(hidden.runId),
        text: expect.stringContaining("hidden findings"),
      }),
    ]);
  },
);

it("gives the outer parent one final answer from a nested parent that yields twice", async () => {
  await activateRegistry();
  const nested = visibleChild("nested-b");
  await spawnVisibleChild({ ...nested, requesterTurnRunId: "requester-a-turn" });
  await yieldParent("requester-a-turn", [nested]);

  const nestedFixture = createRequesterWakeSessionFixture({
    requesterSessionKey: nested.childSessionKey,
    getSessionStore: () => sessionStore,
    getSessionStorePath: () => sessionStorePath,
  });
  const first = visibleChild("c1");
  const second = visibleChild("c2");
  for (const child of [first, second]) {
    await nestedFixture.spawnVisibleChild({ ...child, requesterTurnRunId: nested.runId });
  }
  const yieldNestedTurn = async (runId: string) => {
    const tool = createSessionsYieldTool({
      sessionId: `sess-${nested.runId}`,
      claimYield: createRequesterYieldCallback({
        requesterSessionKey: nested.childSessionKey,
        requesterAgentId: "main",
        requesterTurnRunId: runId,
      }),
      onYield: () => {},
    });
    const result = await tool.execute(`yield-${runId}`, {});
    expect(result?.details).toMatchObject({ status: "yielded" });
    pauseRun(runId, nested.childSessionKey);
  };
  await yieldNestedTurn(nested.runId);
  await nestedFixture.settleTurn(nested.runId, [first, second], true);
  await flushOwnedWork();

  endRun(first.runId, "first partition result");
  await flushOwnedWork();
  expect(resultsFor(nested.childSessionKey)).toHaveLength(1);
  expect(resultsFor(nested.childSessionKey)[0]?.text).toContain("first partition result");

  const adoptedRunId = "run-nested-b-adopted";
  const adopt = (runId: string) =>
    mod.adoptPausedSubagentRunForFollowUp({
      childSessionKey: nested.childSessionKey,
      runId,
      task: "A partition settled",
    });
  expect(await adopt(adoptedRunId)).toBe(true);
  await yieldNestedTurn(adoptedRunId);
  await flushOwnedWork();
  expect(subagentRuns.get(adoptedRunId)?.pauseReason).toBe("sessions_yield");
  expect(resolveSubagentYieldWaitSource(subagentRuns.get(adoptedRunId)!)).toBe("waiting");

  endRun(second.runId, "second partition result");
  await flushOwnedWork();
  expect(resultsFor(nested.childSessionKey)).toHaveLength(2);
  expect(resultsFor(REQUESTER)).toEqual([]);

  const finalRunId = "run-nested-b-final";
  expect(await adopt(finalRunId)).toBe(true);
  endRun(finalRunId, "final answer");
  await flushOwnedWork();

  expect(resultsFor(REQUESTER)).toEqual([
    expect.objectContaining({
      id: resultId(finalRunId),
      text: expect.stringContaining("final answer"),
      resumesRunId: "requester-a-turn",
    }),
  ]);
});

it("reports a stopped child and its finished sibling to a yielded parent once each", async () => {
  await activateRegistry();
  const requesterTurnRunId = "requester-stopped";
  const stopped = visibleChild("stopped");
  const finished = visibleChild("finished");
  const notified = visibleChild("notified");
  const children = [stopped, finished, notified];
  for (const child of children) {
    await spawnVisibleChild({ ...child, requesterTurnRunId });
  }
  await yieldParent(requesterTurnRunId, children);
  await mod.markSubagentRunTerminated({
    runId: notified.runId,
    reason: "killed",
    suppressTaskDelivery: true,
  });
  await mod.retireSubagentObligations(
    expectDefined(mod.getSubagentRunByRunId(notified.runId), "canceled child"),
    () => {},
    { dropResult: true },
  );
  emitLifecycleEvent(
    stopped.runId,
    { phase: "end", endedAt: Date.now(), aborted: true, stopReason: "aborted" },
    { sessionKey: stopped.childSessionKey },
  );
  await flushOwnedWork();
  expect(parentWakes).toHaveLength(1);
  expect(parentWakes[0]).toMatchObject({
    id: resultId(stopped.runId),
    text: expect.stringContaining("status: killed"),
    resumesRunId: undefined,
  });
  expect(parentWakes[0]?.text).toContain("(no output)");

  endRun(finished.runId, "finished sibling findings");
  await flushOwnedWork();
  await vi.advanceTimersByTimeAsync(60_000);
  await sweep();
  expect(parentWakes).toHaveLength(2);
  expect(parentWakes[1]).toMatchObject({
    id: resultId(finished.runId),
    text: expect.stringContaining("finished sibling findings"),
    resumesRunId: requesterTurnRunId,
  });
  expect(parentWakes[1]?.text).not.toContain("run-stopped");
  expect(mod.getSubagentRunByRunId(stopped.runId)).toBeUndefined();
});

it("delivers a yielded result despite an older failed grandchild awaiting cleanup", async () => {
  const oldTime = Date.now() - 5 * 24 * 60 * 60 * 1000;
  const oldParentKey = "agent:main:subagent:old-parent";
  await mod.addSubagentRunForTests({
    runId: "old-parent",
    childSessionKey: oldParentKey,
    childAgentId: "main",
    requesterSessionKey: REQUESTER,
    requesterAgentId: "main",
    createdAt: oldTime,
    endedAt: oldTime + 100,
    delivery: { status: "delivered" },
    cleanupCompletedAt: oldTime + 100,
  });
  await mod.addSubagentRunForTests({
    runId: "old-grandchild",
    childSessionKey: "agent:main:subagent:old-grandchild",
    childAgentId: "main",
    requesterSessionKey: oldParentKey,
    requesterAgentId: "main",
    createdAt: oldTime + 10,
    endedAt: oldTime + 50,
    outcome: { status: "error", error: "Gateway lifecycle dispatch unavailable" },
    completion: { required: true, resultText: "unrelated old result" },
  });
  const requesterTurnRunId = "current-requester";
  const child = visibleChild("current-child");
  await spawnVisibleChild({ ...child, requesterTurnRunId });
  await yieldParent(requesterTurnRunId, [child]);
  endRun(child.runId, "current counting result");
  await waitForDeliveredCleanup(child.runId);

  expect(resultsFor(REQUESTER)).toHaveLength(1);
  expect(resultsFor(REQUESTER)[0]?.text).toContain("current counting result");
  expect(resultsFor(REQUESTER)[0]?.text).not.toContain("unrelated old result");
  const oldGrandchild = mod.getSubagentRunByRunId("old-grandchild");
  expect(oldGrandchild?.delivery?.status).toBe("pending");
  expect(oldGrandchild?.cleanupCompletedAt).toBeUndefined();
});

it("keeps the chat of a child with a raw session key after its result was read", async () => {
  const context = await activateRegistry();
  const requesterTurnRunId = "requester-raw";
  const child = { ...visibleChild("raw"), childSessionKey: "global" };
  await mod.registerSubagentRun(
    createSubagentRunParams({
      ...child,
      childAgentId: "main",
      sessionEntry: await prepareChildSession(child.childSessionKey, "sess-raw"),
      requesterSessionKey: REQUESTER,
      requesterAgentId: "main",
      requesterTurnRunId,
      gatewayContextResolver: context.resolveGatewayContext,
    }),
  );
  await yieldParent(requesterTurnRunId, [child]);
  endRun(child.runId, "raw complete");
  await waitForDeliveredCleanup(child.runId);
  await activateRegistry(context);
  await sweep();

  expect(parentWakes).toHaveLength(1);
  const retained = loadSubagentRegistryFromSqlite().get(child.runId);
  expect(retained).toMatchObject({
    childSessionKey: "global",
    childAgentId: "main",
    childSessionIdentity: { sessionId: "sess-raw", lifecycleRevision: "original" },
    delivery: { status: "delivered" },
    cleanupCompletedAt: expect.any(Number),
    browserCleanupDispatchedAt: expect.any(Number),
  });
  expect(retained?.execution.suppressSessionEffects).not.toBe(true);
  expect(
    loadExactSessionEntryReadOnly({
      agentId: "main",
      storePath: sessionStorePath,
      sessionKey: "global",
    })?.entry,
  ).toMatchObject({ sessionId: "sess-raw", lifecycleRevision: "original" });
});

it("delivers an adopted self-yield follow-up once while the parent is still reading it", async () => {
  const context = await activateRegistry();
  const childSessionKey = "agent:main:subagent:self-yield-followup";
  const kickoffRunId = "run-self-yield-kickoff";
  const followupRunId = "run-self-yield-followup";
  const sessionEntry = await prepareChildSession(childSessionKey, "sess-self-yield-followup");
  const register = (runId: string, expectsCompletionMessage: boolean) =>
    mod.registerSubagentRun(
      createSubagentRunParams({
        runId,
        childSessionKey,
        sessionEntry,
        requesterSessionKey: REQUESTER,
        requesterAgentId: "main",
        expectsCompletionMessage,
        gatewayContextResolver: context.resolveGatewayContext,
      }),
    );
  await register(kickoffRunId, true);
  await mod.claimSubagentYield({
    runId: kickoffRunId,
    sessionKey: childSessionKey,
    agentId: "main",
    waitForMessage: true,
    hasPendingWork: () => false,
  });
  await register(followupRunId, false);
  pauseRun(kickoffRunId, childSessionKey);
  await flushOwnedWork();
  expect(resultsFor(REQUESTER)).toEqual([]);

  holdParentTurn(followupRunId);
  const wakesBefore = parentWakes.length;
  endRun(followupRunId, "follow-up completed");
  await waitForWakes(wakesBefore + 1);
  await mod.testing.sweepOnceForTests();
  await flushAsync();
  endParentTurn(followupRunId);
  await waitForDeliveredCleanup(followupRunId);
  await sweep();
  expect(resultsFor(REQUESTER)).toEqual([
    expect.objectContaining({
      id: resultId(followupRunId),
      text: expect.stringContaining("follow-up completed"),
    }),
  ]);
});

it.each([
  {
    pendingStop: false,
    error:
      "A Gateway restart interrupted this subagent before it finished. Its chat is saved. Send it a message to continue the work.",
    endedReason: "gateway-restart",
  },
  { pendingStop: true, error: "operator requested Stop", endedReason: "subagent-killed" },
])(
  "reports a child that was live at shutdown after the restart (pending Stop=$pendingStop)",
  async ({ pendingStop, error, endedReason }) => {
    const context = await activateRegistry();
    const resolver = expectDefined(context.resolveGatewayContext, "draining Gateway context");
    const child = visibleChild("shutdown");
    const sessionEntry = await prepareChildSession(child.childSessionKey, "sess-shutdown");
    await mod.addSubagentRunForTests({
      ...child,
      childAgentId: "main",
      childSessionIdentity: sessionEntry,
      requesterSessionKey: REQUESTER,
      requesterAgentId: "main",
      killIntent: pendingStop ? { requestedAt: Date.now(), reason: error } : undefined,
    });
    bindGatewayContextResolver(subagentRuns.get(child.runId)!, resolver);
    const claim = claimAgentRunContext(
      child.runId,
      { sessionKey: child.childSessionKey, sessionId: sessionEntry.sessionId },
      { trackOwner: true },
    );
    onTestFinished(() => releaseAgentRunContext(child.runId, claim));

    await mod.terminateLiveSubagentsForShutdown(resolver);

    const settled = loadSubagentRegistryFromSqlite().get(child.runId);
    expect(settled).toMatchObject({
      endedReason,
      execution: { status: "terminal", outcome: { status: "error", error } },
    });
    expect(settled?.killIntent).toBeUndefined();
    expect(parentWakes).toEqual([]);

    releaseAgentRunContext(child.runId, claim);
    await restartGateway();
    await flushOwnedWork();
    await vi.advanceTimersByTimeAsync(PROVISIONAL_KILL_RECONCILIATION_MS);
    await sweep();
    expect(parentWakes).toEqual([
      expect.objectContaining({
        id: resultId(child.runId),
        to: REQUESTER,
        text: expect.stringContaining(error),
      }),
    ]);
  },
);

it("wakes a yielded parent when startup fails its child's unreachable yield", async () => {
  const child = visibleChild("restart-lost-yield");
  const parentRunId = "parent-before-restart";
  await spawnVisibleChild({ ...child, requesterTurnRunId: parentRunId });
  await yieldParent(parentRunId, [child]);
  pauseRun(child.runId, child.childSessionKey);
  await flushOwnedWork();
  expect(subagentRuns.get(child.runId)?.pauseReason).toBe("sessions_yield");
  for (const [sessionKey, runId] of [
    [REQUESTER, parentRunId],
    [child.childSessionKey, child.runId],
  ] as const) {
    for (const data of [
      { phase: "start" },
      { phase: "end", yielded: true, livenessState: "paused", stopReason: "end_turn" },
    ]) {
      await persistGatewaySessionLifecycleEvent({
        sessionKey,
        agentId: "main",
        event: { runId, sessionId: sessionStore[sessionKey]!.sessionId, ts: Date.now(), data },
      });
    }
  }
  await resumeMarkedSessions({
    context: createGatewayContext(),
    signal: new AbortController().signal,
    log: { warn: vi.fn() },
  });
  await waitForDeliveredCleanup(child.runId);

  const statusOf = (sessionKey: string) =>
    loadExactSessionEntryReadOnly({ agentId: "main", sessionKey })?.entry.status;
  expect(statusOf(child.childSessionKey)).toBe("failed");
  expect(statusOf(REQUESTER)).not.toBe("failed");
  expect(resultsFor(REQUESTER)).toEqual([
    expect.objectContaining({
      id: resultId(child.runId),
      text: expect.stringContaining("no registered continuation can resume it"),
      resumesRunId: parentRunId,
    }),
  ]);
});
