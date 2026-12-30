// Spawn admission verifies model account facts. Provision them through the
// shared spawn-model fixture so the chain never depends on an ambient account.
import "./subagents/spawn/subagent-spawn-model.mocks.shared.js";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type GatewayRequest = {
  method?: string;
  params?: Record<string, unknown>;
};

const gatewayState = vi.hoisted(() => ({
  runCounter: 0,
  waitResults: new Map<string, { status: string; startedAt?: number; endedAt?: number }>(),
}));

const callGatewayMock = vi.hoisted(() =>
  vi.fn(async (request: GatewayRequest) => {
    if (request.method === "agent") {
      gatewayState.runCounter += 1;
      return {
        runId: `run-${gatewayState.runCounter}`,
        status: "accepted",
        acceptedAt: Date.now(),
      };
    }
    if (request.method === "agent.wait") {
      const runId =
        typeof request.params?.runId === "string" ? request.params.runId.trim() : undefined;
      return (runId && gatewayState.waitResults.get(runId)) || { status: "pending" };
    }
    if (request.method === "chat.history") {
      return { messages: [] };
    }
    return { ok: true };
  }),
);

const chainCost = vi.hoisted(() => ({
  writeFailsFor: undefined as string | undefined,
  beforeCostWrite: undefined as (() => Promise<void>) | undefined,
}));

// mock-isolation: Continuation wakes are recorded without running the session-event handoff.
vi.mock("../auto-reply/continuation/continuation-wake.js", () => ({
  requestContinuationWake: vi.fn(() => undefined),
}));
// mock-isolation: Gateway calls get scripted replies; no live Gateway is contacted.
vi.mock("../gateway/call.js", () => ({
  callGateway: (...args: [GatewayRequest]) => callGatewayMock(...args),
}));
vi.mock("../gateway/server-plugin-in-process-dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/server-plugin-in-process-dispatch.js")>()),
  dispatchGatewayMethodInProcess: vi.fn(
    async (_method: string, params: Record<string, unknown>) => ({
      runId: typeof params.idempotencyKey === "string" ? params.idempotencyKey : "return-run",
      status: "accepted",
    }),
  ),
}));
// The child's first chain-cost write can fail; completion then folds that cost into queued
// rows. The next write that carries the child's chain cost can run a hook first.
vi.mock("../config/sessions/session-accessor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions/session-accessor.js")>();
  return {
    ...actual,
    updateSessionEntry: async (...args: Parameters<typeof actual.updateSessionEntry>) => {
      const [scope, update] = args;
      const probeCurrent = () =>
        actual.loadSessionEntry({
          hydrateSkillPromptRefs: false,
          readConsistency: "latest",
          sessionKey: scope.sessionKey,
          storePath: scope.storePath,
        }) ?? ({} as Awaited<ReturnType<typeof actual.updateSessionEntry>> & {});
      if (scope.sessionKey === chainCost.writeFailsFor) {
        const patch = await update(probeCurrent());
        if (patch && "continuationChainTokens" in patch && !("continuationChainCount" in patch)) {
          chainCost.writeFailsFor = undefined;
          throw new Error("child chain cost write failed");
        }
      }
      const beforeCostWrite = chainCost.beforeCostWrite;
      if (beforeCostWrite && scope.sessionKey.includes(":subagent:")) {
        const patch = await update(probeCurrent());
        if (patch && "continuationChainTokens" in patch) {
          chainCost.beforeCostWrite = undefined;
          await beforeCostWrite();
        }
      }
      return await actual.updateSessionEntry(...args);
    },
  };
});
// mock-isolation: Browser cleanup has owner tests; these cases load no browser plugin.
vi.mock("../browser-lifecycle-cleanup.js", () => ({
  cleanupBrowserSessionsForLifecycleEnd: vi.fn(async () => {}),
}));
// mock-isolation: Plugin runtime activation has owner tests; these cases load no plugins.
vi.mock("./runtime-plugins.js", () => ({
  loadAgentRuntimePluginRegistryHandle: vi.fn(),
}));

import { resetContinuationCustodyProjection } from "../auto-reply/continuation/custody/custody-projection.js";
import { hydrateContinuationCustody } from "../auto-reply/continuation/custody/custody-store.js";
import {
  custodyStateForTest,
  listCustodyRecordsForTest,
} from "../auto-reply/continuation/custody/custody.test-support.js";
import { recoverPendingContinuationDelegates } from "../auto-reply/continuation/delegate-dispatch-recovery.js";
import { resetDelegateDispatchHedgesForTests } from "../auto-reply/continuation/delegate-dispatch.js";
import {
  annotateQueuedDelegatesChainTokensFold,
  continuationBracketDelegateRecordId,
  enqueuePendingDelegate,
  resetDelegateStoreForTests,
} from "../auto-reply/continuation/delegate-store.js";
import { resetContinueDelegateTurnAdmissionForTests } from "../auto-reply/continuation/delegate-turn-admission.js";
import { captureContinuationQueueContext } from "../auto-reply/continuation/queue-context.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { emitAgentEvent, resetAgentEventsForTest } from "../infra/agent-events.js";
import { loadPendingSessionDeliveries } from "../infra/session-delivery-queue-storage.js";
import { resetSystemEventsForTest } from "../infra/system-events.js";
import {
  getActiveGatewayRootWorkCount,
  getActiveGatewayRootWorkHolders,
} from "../process/gateway-work-admission.js";
import { defaultRuntime } from "../runtime.js";
import { closeOpenClawAgentDatabasesForTestAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { createOpenClawContinuationTools } from "./openclaw-tools.continuation.js";
import { SessionManager } from "./sessions/session-manager.js";
import { coordinateSubagentContinuation } from "./subagent-announce.continuation.runtime.js";
import { loadSessionEntryByKey } from "./subagents/announce/subagent-announce-delivery.js";
import { listSubagentRunsForRequester } from "./subagents/registry/subagent-registry-read.js";
import { getSubagentRunByRunId } from "./subagents/registry/subagent-registry.js";
import { resetSubagentRegistryForTests } from "./subagents/registry/subagent-registry.test-helpers.js";
import { spawnSubagentDirect } from "./subagents/spawn/subagent-spawn.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";

const rootSessionKey = "agent:main:root";
let stateDir: string;

function makeConfig(): OpenClawConfig {
  return {
    session: { mainKey: "main", scope: "per-sender" as const },
    agents: {
      entries: { main: {} },
      defaults: {
        workspace: process.cwd(),
        model: { primary: "openai/gpt-5.5" },
        subagents: { maxSpawnDepth: 10, maxChildrenPerAgent: 10 },
        continuation: {
          enabled: true,
          maxChainLength: 10,
          costCapTokens: 500_000,
          minDelayMs: 25,
          maxDelayMs: 2_000,
          maxDelegatesPerTurn: 10,
          crossSessionTargeting: "disabled" as const,
        },
      },
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() <= deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise<void>((resolveTurn) => {
      setTimeout(resolveTurn, 20);
    });
  }
  throw new Error("timed out waiting for condition");
}

async function settle(ms: number) {
  await new Promise<void>((resolveTurn) => {
    setTimeout(resolveTurn, ms);
  });
  await waitFor(() => getActiveGatewayRootWorkCount() === 0);
}

async function delegateRows(ownerSessionKey: string, task: string) {
  return (await listCustodyRecordsForTest({ ownerSessionKey, kinds: ["delegate"] }))
    .map((record) => ({ record, state: custodyStateForTest(record) }))
    .filter((row) => row.state.task === task);
}

/** Gateway agent dispatches carrying this delegate's task. */
function dispatchesOf(task: string) {
  return callGatewayMock.mock.calls.filter(
    ([request]) => request.method === "agent" && JSON.stringify(request.params).includes(task),
  ).length;
}

async function queueToolDelegate(childSessionKey: string, runId: string, task: string) {
  const tool = createOpenClawContinuationTools({
    config: makeConfig(),
    runSessionKey: childSessionKey,
    runId,
    drainsContinuationDelegateQueue: true,
  }).find((candidate) => candidate.name === "continue_delegate");
  if (!tool) {
    throw new Error("continue_delegate was not registered");
  }
  const result = await tool.execute(`queue-${task}-${Date.now()}`, { task });
  expect(result?.details).toMatchObject({ status: "scheduled" });
}

async function spawnRunA(chain: boolean) {
  const spawnA = await spawnSubagentDirect(
    {
      task: chain ? "[continuation:chain-hop:1] run A" : "run A",
      drainsContinuationDelegateQueue: true,
      continuationChainState: { count: 1, startedAt: Date.now(), tokens: 0, chainId: "tb" },
    },
    { agentSessionKey: rootSessionKey, agentChannel: "discord", agentTo: "chan-root" },
  );
  if (spawnA.status !== "accepted") {
    throw new Error(`run A spawn failed: ${JSON.stringify(spawnA)}`);
  }
  const runA = spawnA.runId as string;
  return {
    childSessionKey: spawnA.childSessionKey as string,
    runA,
    task: chain ? "[continuation:chain-hop:1] run A" : "run A",
    startedAt: getSubagentRunByRunId(runA)?.execution.startedAt ?? Date.now(),
  };
}

async function endRun(params: {
  runId: string;
  sessionKey: string;
  startedAt: number;
  endedAt: number;
  text: string;
}) {
  const entry = getSubagentRunByRunId(params.runId);
  const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
  let sessionId =
    entry?.execution.transcriptTarget?.sessionId ??
    entry?.childSessionIdentity?.sessionId ??
    (await loadSessionEntryByKey(params.sessionKey))?.sessionId;
  if (!sessionId) {
    sessionId = `session-${params.runId}`;
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: params.sessionKey, storePath },
      { sessionId, updatedAt: params.endedAt },
    );
  }
  const manager = await SessionManager.openAsync({
    agentId: "main",
    sessionKey: params.sessionKey,
    sessionId,
    storePath,
  });
  await manager.appendMessageAsync({
    ...makeAgentAssistantMessage({
      content: [{ type: "text", text: params.text }],
      stopReason: "stop",
      timestamp: params.endedAt,
    }),
    __openclaw: { runId: params.runId, runTerminal: true },
  } as never);
  gatewayState.waitResults.set(params.runId, {
    status: "ok",
    startedAt: params.startedAt,
    endedAt: params.endedAt,
  });
  emitAgentEvent({
    runId: params.runId,
    stream: "lifecycle",
    sessionKey: params.sessionKey,
    data: {
      phase: "end",
      startedAt: params.startedAt,
      endedAt: params.endedAt,
      terminalReply: { disposition: "visible", text: params.text },
    },
  });
}

/** Run A's election again, as an announce retry or a restarted Gateway's recovery does. */
async function replayElection(run: Awaited<ReturnType<typeof spawnRunA>>, findings: string) {
  const runRecord = getSubagentRunByRunId(run.runA);
  const endedAt = runRecord?.execution.endedAt;
  expect(endedAt).toBeTypeOf("number");
  return await coordinateSubagentContinuation({
    cfg: makeConfig(),
    childSessionKey: run.childSessionKey,
    childAgentId: "main",
    childRunId: run.runA,
    ...(runRecord?.childSessionIdentity
      ? { childSessionIdentity: runRecord.childSessionIdentity }
      : {}),
    ...(runRecord?.completion?.usage
      ? {
          childUsageTokens:
            runRecord.completion.usage.inputTokens + runRecord.completion.usage.outputTokens,
        }
      : {}),
    ...(runRecord?.completion?.usageAbsentAtTerminal ? { childUsageAbsentAtTerminal: true } : {}),
    childRunEndedAt: endedAt,
    targetRequesterSessionKey: rootSessionKey,
    targetRequesterOrigin: { channel: "discord", to: "chan-root" },
    task: run.task,
    findings,
    skipAnnounceDelivery: false,
    loadEntry: async (sessionKey) => await loadSessionEntryByKey(sessionKey),
    invalidateSessionEntry: () => {},
  });
}

describe("a run that queues tool delegates and ends with a bracket delegate", () => {
  beforeEach(async () => {
    gatewayState.runCounter = 0;
    gatewayState.waitResults.clear();
    chainCost.writeFailsFor = undefined;
    chainCost.beforeCostWrite = undefined;
    callGatewayMock.mockClear();
    stateDir = mkdtempSync(join(tmpdir(), "openclaw-tool-and-bracket-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    await hydrateContinuationCustody();
    resetAgentEventsForTest();
    await resetSubagentRegistryForTests();
    resetDelegateStoreForTests();
    resetContinueDelegateTurnAdmissionForTests();
    resetSystemEventsForTest();
    setRuntimeConfigSnapshot(makeConfig());
    await upsertSessionEntryCore(
      {
        sessionKey: rootSessionKey,
        agentId: "main",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      },
      { sessionId: "sess-root", updatedAt: Date.now() },
    );
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    try {
      await waitFor(() => getActiveGatewayRootWorkCount() === 0);
    } catch {
      throw new Error(
        `Gateway root work still active at teardown: ${getActiveGatewayRootWorkHolders().join(", ")}`,
      );
    }
    vi.restoreAllMocks();
    resetDelegateDispatchHedgesForTests();
    clearRuntimeConfigSnapshot();
    resetSystemEventsForTest();
    resetDelegateStoreForTests();
    resetContinueDelegateTurnAdmissionForTests();
    await resetSubagentRegistryForTests();
    resetAgentEventsForTest();
    resetContinuationCustodyProjection();
    vi.unstubAllEnvs();
    await closeOpenClawAgentDatabasesForTestAsync();
    await closeOpenClawStateDatabaseAsync();
    rmSync(stateDir, { recursive: true, force: true });
    expect(existsSync(stateDir)).toBe(false);
  });

  it.for<{
    work: string;
    chain: boolean;
    toolTasks: readonly string[];
    bracket?: { task: string; delay?: string };
    runEnd?: "ahead of the clock" | "before the tool rows";
  }>([
    {
      work: "a tool delegate and a bracket",
      chain: true,
      toolTasks: ["TB-TOOL"],
      bracket: { task: "TB-BRACKET" },
    },
    {
      work: "a non-chain tool delegate and a bracket",
      chain: false,
      toolTasks: ["TB-TOOL"],
      bracket: { task: "TB-BRACKET" },
    },
    {
      work: "a tool delegate and a delayed bracket",
      chain: true,
      toolTasks: ["TB-TOOL"],
      bracket: { task: "TB-BRACKET", delay: "+1s" },
    },
    {
      work: "two tool delegates and a bracket",
      chain: true,
      toolTasks: ["TB-TOOL-ONE", "TB-TOOL-TWO"],
      bracket: { task: "TB-BRACKET" },
    },
    {
      work: "a tool delegate and a bracket with the same task",
      chain: true,
      toolTasks: ["TB-SAME"],
      bracket: { task: "TB-SAME" },
    },
    {
      work: "a tool delegate and a bracket, run end stamped ahead of the clock",
      chain: true,
      toolTasks: ["TB-TOOL"],
      bracket: { task: "TB-BRACKET" },
      runEnd: "ahead of the clock",
    },
    {
      work: "a tool delegate recorded after the run's end and a bracket",
      chain: true,
      toolTasks: ["TB-TOOL"],
      bracket: { task: "TB-BRACKET" },
      runEnd: "before the tool rows",
    },
    {
      work: "a late tool delegate and a same-task bracket",
      chain: true,
      toolTasks: ["TB-SAME-LATE"],
      bracket: { task: "TB-SAME-LATE" },
      runEnd: "before the tool rows",
    },
    { work: "a tool delegate only", chain: true, toolTasks: ["TB-TOOL"] },
    { work: "two tool delegates only", chain: true, toolTasks: ["TB-TOOL-ONE", "TB-TOOL-TWO"] },
    { work: "a bracket only", chain: true, toolTasks: [], bracket: { task: "TB-BRACKET" } },
  ])("dispatches each of $work exactly once, and a replayed election adds none", async (c) => {
    const run = await spawnRunA(c.chain);
    // An aborted run can record its end before a tool call it started commits its row.
    const endedBeforeTools = Date.now();
    await waitFor(() => Date.now() > endedBeforeTools);
    for (const task of c.toolTasks) {
      await queueToolDelegate(run.childSessionKey, run.runA, task);
    }
    const findings = c.bracket
      ? `A done [[CONTINUE_DELEGATE: ${c.bracket.task}${c.bracket.delay ? ` ${c.bracket.delay}` : ""}]]`
      : "A done";
    const expected = new Map<string, number>();
    for (const task of [...c.toolTasks, ...(c.bracket ? [c.bracket.task] : [])]) {
      expected.set(task, (expected.get(task) ?? 0) + 1);
    }
    await endRun({
      runId: run.runA,
      sessionKey: run.childSessionKey,
      startedAt: run.startedAt,
      endedAt:
        c.runEnd === "ahead of the clock"
          ? Date.now() + 60_000
          : c.runEnd === "before the tool rows"
            ? endedBeforeTools
            : Date.now(),
      text: findings,
    });
    const firstDispatched = c.toolTasks.length > 0 ? c.toolTasks : [c.bracket?.task ?? ""];
    await waitFor(() => firstDispatched.every((task) => dispatchesOf(task) > 0), 15_000);
    await settle(200);

    // A's own election, before any replay: every intent once, the delayed bracket still queued.
    for (const [task, count] of expected) {
      const delayedBracket = c.bracket?.delay !== undefined && task === c.bracket.task;
      expect(dispatchesOf(task), task).toBe(delayedBracket ? 0 : count);
    }
    if (c.bracket?.delay) {
      expect(
        (await delegateRows(run.childSessionKey, c.bracket.task)).map((row) => row.record.status),
      ).toEqual(["queued"]);
    }

    const replayed = await replayElection(run, findings);
    expect(replayed.originDelegateFlowStatus).toBe(
      c.bracket ? (c.bracket.delay ? "queued" : "succeeded") : undefined,
    );
    await waitFor(
      () => [...expected].every(([task, count]) => dispatchesOf(task) >= count),
      15_000,
    );
    await settle(c.bracket?.delay ? 1_500 : 200);

    for (const [task, count] of expected) {
      expect(dispatchesOf(task), task).toBe(count);
      const rows = await delegateRows(run.childSessionKey, task);
      expect(rows, task).toHaveLength(count);
      for (const row of rows) {
        expect(row.state.originRunId, task).toBe(run.runA);
        expect(row.record.status, task).toBe("succeeded");
      }
    }
    const delegateRuns = [rootSessionKey, run.childSessionKey]
      .flatMap((sessionKey) => listSubagentRunsForRequester(sessionKey))
      .filter((entry) => [...expected.keys()].some((task) => entry.task.includes(task)));
    expect(delegateRuns).toHaveLength([...expected.values()].reduce((sum, n) => sum + n, 0));
    expect(new Set(delegateRuns.map((entry) => entry.requesterTurnRunId))).toEqual(
      new Set([run.runA]),
    );
  });

  it("keeps a finished run open while its delayed delegate waits, and gives that run the return", async () => {
    const run = await spawnRunA(false);
    await endRun({
      runId: run.runA,
      sessionKey: run.childSessionKey,
      startedAt: run.startedAt,
      endedAt: Date.now(),
      text: "A done [[CONTINUE_DELEGATE: TB-WAIT +2s]]",
    });
    const statuses = async () =>
      (await delegateRows(run.childSessionKey, "TB-WAIT")).map((row) => row.record.status);
    await waitFor(async () => (await statuses()).length > 0, 15_000);
    await settle(500);

    expect(await statuses()).toEqual(["queued"]);
    expect(dispatchesOf("TB-WAIT")).toBe(0);
    expect(getSubagentRunByRunId(run.runA)?.cleanupCompletedAt).toBeUndefined();

    const delegateRun = () =>
      listSubagentRunsForRequester(run.childSessionKey).find((entry) =>
        entry.task.includes("TB-WAIT"),
      );
    await waitFor(() => delegateRun() !== undefined, 15_000);
    const delegate = delegateRun();
    if (!delegate) {
      throw new Error("the delayed delegate has no run");
    }
    await endRun({
      runId: delegate.runId,
      sessionKey: delegate.childSessionKey,
      startedAt: delegate.execution.startedAt ?? Date.now(),
      endedAt: Date.now(),
      text: "TB-WAIT-ANSWER",
    });
    const returns = async () =>
      (await loadPendingSessionDeliveries(captureContinuationQueueContext())).filter(
        (entry) =>
          entry.kind === "systemEvent" &&
          entry.sessionKey === run.childSessionKey &&
          entry.text.includes("TB-WAIT-ANSWER"),
      );
    await waitFor(async () => (await returns()).length > 0, 15_000);
    await settle(200);
    expect(await returns()).toHaveLength(1);
  });

  it("stages a post-compaction bracket beside a tool delegate once, and a replay stages none", async () => {
    const run = await spawnRunA(true);
    await queueToolDelegate(run.childSessionKey, run.runA, "TB-TOOL");
    const findings = "A done [[CONTINUE_DELEGATE: TB-STAGED | post-compaction]]";
    // Stamped ahead of the clock, so only the staged record's own identity can find it again.
    await endRun({
      runId: run.runA,
      sessionKey: run.childSessionKey,
      startedAt: run.startedAt,
      endedAt: Date.now() + 60_000,
      text: findings,
    });
    await waitFor(() => dispatchesOf("TB-TOOL") > 0, 15_000);
    await settle(200);
    const staged = async () =>
      (
        await listCustodyRecordsForTest({
          ownerSessionKey: run.childSessionKey,
          kinds: ["post_compaction"],
        })
      )
        .map((record) => ({ status: record.status, state: custodyStateForTest(record) }))
        .filter((row) => row.state.task === "TB-STAGED")
        .map((row) => [row.status, row.state.originRunId]);
    expect(await staged()).toEqual([["queued", run.runA]]);

    await expect(replayElection(run, findings)).resolves.toMatchObject({
      originDelegateFlowStatus: "queued",
    });
    await settle(200);
    expect(await staged()).toEqual([["queued", run.runA]]);
    expect(dispatchesOf("TB-TOOL")).toBe(1);
    expect(dispatchesOf("TB-STAGED")).toBe(0);
  });

  it("neither elects again nor counts as elected the bracket row an earlier build wrote, and says so", async () => {
    const run = await spawnRunA(true);
    const runAEndedAt = Date.now();
    await waitFor(() => Date.now() > runAEndedAt);
    // What an earlier build's coordination wrote for A's bracket before a restart: a bare record
    // ID, A's origin, created after A ended, queued behind the delay it clamped `+1s` to.
    const legacy = await enqueuePendingDelegate(run.childSessionKey, {
      task: "TB-LEGACY-BRACKET",
      delayMs: 1_000,
      originRunId: run.runA,
    });
    const realNow = Date.now.bind(Date);
    const dispatchClock = vi.spyOn(Date, "now").mockImplementation(() => legacy.createdAt);
    const findings = "A done [[CONTINUE_DELEGATE: TB-LEGACY-BRACKET +1s]]";
    await endRun({
      runId: run.runA,
      sessionKey: run.childSessionKey,
      startedAt: run.startedAt,
      endedAt: runAEndedAt,
      text: findings,
    });
    const quarantineRecordId = continuationBracketDelegateRecordId(run.childSessionKey, run.runA);
    const receipts = async () =>
      (await loadPendingSessionDeliveries(captureContinuationQueueContext())).filter(
        (entry) =>
          entry.kind === "systemEvent" &&
          entry.text.includes(quarantineRecordId) &&
          entry.text.includes(legacy.recordId),
      );
    await waitFor(async () => (await receipts()).length > 0, 15_000);
    await waitFor(() => getActiveGatewayRootWorkCount() === 0);

    const statuses = async () =>
      Object.fromEntries(
        (await delegateRows(run.childSessionKey, "TB-LEGACY-BRACKET")).map((row) => [
          row.record.recordId,
          row.record.status,
        ]),
      );
    expect(await statuses()).toEqual({
      [legacy.recordId]: "queued",
      [quarantineRecordId]: "failed",
    });
    // The pending bare row holds the completion, whether or not its delay has run out yet.
    expect(["queued", "running"]).toContain(
      (await replayElection(run, findings)).originDelegateFlowStatus,
    );
    expect(await receipts()).toHaveLength(1);

    // Startup recovery owns the bare row and dispatches it once; the held election stays.
    resetDelegateDispatchHedgesForTests();
    dispatchClock.mockImplementation(() => Math.max(realNow(), legacy.createdAt + 1_001));
    await recoverPendingContinuationDelegates({
      queuedCreatedAtOrBefore: Date.now(),
      includeRunningUpdatedAtOrBefore: Date.now(),
    });
    await waitFor(() => dispatchesOf("TB-LEGACY-BRACKET") > 0, 15_000);
    await settle(1_000);
    expect(dispatchesOf("TB-LEGACY-BRACKET")).toBe(1);
    expect(await statuses()).toEqual({
      [legacy.recordId]: "succeeded",
      [quarantineRecordId]: "failed",
    });
  });
  it.for<{ drain: string; toolTask?: string; findings: string; dispatched: string }>([
    {
      drain: "dispatches the run's tool delegate",
      toolTask: "TB-FOLD-TOOL",
      findings: "A done",
      dispatched: "TB-FOLD-TOOL",
    },
    {
      drain: "persists the bracket's chain state",
      findings: "A done [[CONTINUE_DELEGATE: TB-FOLD-BRACKET]]",
      dispatched: "TB-FOLD-BRACKET",
    },
  ])(
    "keeps a queued row's earlier chain-cost fold when the run's drain $drain",
    async ({ toolTask, findings, dispatched }) => {
      const run = await spawnRunA(true);
      if (toolTask) {
        await queueToolDelegate(run.childSessionKey, run.runA, toolTask);
      }
      // An earlier completion folded the chain cost it could not persist into this row.
      const childEntryForFold = await loadSessionEntryByKey(run.childSessionKey);
      const earlier = await enqueuePendingDelegate(run.childSessionKey, {
        task: "TB-EARLIER-FOLD",
        delayMs: 4_000,
        originRunId: "run-earlier",
        chainTokensFold: 77,
        ...(childEntryForFold?.sessionId &&
        childEntryForFold.lifecycleRevision &&
        childEntryForFold.continuationChainId
          ? {
              chainTokensFoldOrigin: {
                sessionId: childEntryForFold.sessionId,
                lifecycleRevision: childEntryForFold.lifecycleRevision,
                chainId: childEntryForFold.continuationChainId,
              },
            }
          : {}),
      });
      await endRun({
        runId: run.runA,
        sessionKey: run.childSessionKey,
        startedAt: run.startedAt,
        endedAt: Date.now(),
        text: findings,
      });
      await waitFor(() => dispatchesOf(dispatched) > 0, 15_000);
      await settle(200);

      const [row] = await delegateRows(run.childSessionKey, "TB-EARLIER-FOLD");
      expect(row?.state.chainTokensFold).toBe(77);
      expect(row?.record).toMatchObject({ status: "queued", revision: earlier.revision });

      // After a restart, recovery folds that earlier cost into the child's chain cost.
      resetDelegateDispatchHedgesForTests();
      const tokensBefore =
        (await loadSessionEntryByKey(run.childSessionKey))?.continuationChainTokens ?? 0;
      await recoverPendingContinuationDelegates({
        queuedCreatedAtOrBefore: Date.now(),
        includeRunningUpdatedAtOrBefore: Date.now(),
      });
      await waitFor(() => dispatchesOf("TB-EARLIER-FOLD") > 0, 15_000);
      await settle(200);
      expect((await loadSessionEntryByKey(run.childSessionKey))?.continuationChainTokens).toBe(
        tokensBefore + 77,
      );
    },
  );

  it("clears the chain-cost fold its own completion annotated once its drain persists it", async () => {
    const run = await spawnRunA(true);
    await upsertSessionEntryCore(
      {
        sessionKey: run.childSessionKey,
        agentId: "main",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      },
      { inputTokens: 1_000 },
    );
    chainCost.writeFailsFor = run.childSessionKey;
    await enqueuePendingDelegate(run.childSessionKey, {
      task: "TB-ANNOTATED",
      delayMs: 4_000,
      originRunId: run.runA,
    });
    // The policy refuses this bracket, so the delayed row stays queued behind the drain.
    await endRun({
      runId: run.runA,
      sessionKey: run.childSessionKey,
      startedAt: run.startedAt,
      endedAt: Date.now(),
      text: "A done [[CONTINUE_DELEGATE: TB-REFUSED | target=agent:main:elsewhere]]",
    });
    await waitFor(
      async () =>
        ((await loadSessionEntryByKey(run.childSessionKey))?.continuationChainTokens ?? 0) >= 1_000,
      15_000,
    );
    await settle(200);

    const [row] = await delegateRows(run.childSessionKey, "TB-ANNOTATED");
    expect(row?.record.status).toBe("queued");
    expect(row?.state.chainTokensFold).toBeUndefined();

    // After a restart, recovery does not fold the persisted cost a second time.
    resetDelegateDispatchHedgesForTests();
    chainCost.writeFailsFor = undefined;
    const tokensBefore = (await loadSessionEntryByKey(run.childSessionKey))
      ?.continuationChainTokens;
    await recoverPendingContinuationDelegates({
      queuedCreatedAtOrBefore: Date.now(),
      includeRunningUpdatedAtOrBefore: Date.now(),
    });
    await waitFor(() => dispatchesOf("TB-ANNOTATED") > 0, 15_000);
    await settle(200);
    expect((await loadSessionEntryByKey(run.childSessionKey))?.continuationChainTokens).toBe(
      tokensBefore,
    );
    expect(dispatchesOf("TB-REFUSED")).toBe(0);
  });

  it("keeps a fold another completion wrote on a row before this completion's cost is cleared", async () => {
    const run = await spawnRunA(true);
    await upsertSessionEntryCore(
      {
        sessionKey: run.childSessionKey,
        agentId: "main",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      },
      { inputTokens: 1_000 },
    );
    chainCost.writeFailsFor = run.childSessionKey;
    await enqueuePendingDelegate(run.childSessionKey, {
      task: "TB-ANNOTATED",
      delayMs: 4_000,
      originRunId: run.runA,
    });
    // Once this completion's cost is durable but before its copies are cleared, another
    // completion whose chain-cost write also failed folds its own cost into the same row.
    const seen: { annotated?: unknown; foldedRows?: readonly string[] } = {};
    chainCost.beforeCostWrite = async () => {
      const [annotated] = await delegateRows(run.childSessionKey, "TB-ANNOTATED");
      seen.annotated = annotated?.state.chainTokensFold;
      seen.foldedRows = await annotateQueuedDelegatesChainTokensFold(
        run.childSessionKey,
        123,
        {},
        "continuation-fold-another-completion",
      );
    };
    await endRun({
      runId: run.runA,
      sessionKey: run.childSessionKey,
      startedAt: run.startedAt,
      endedAt: Date.now(),
      text: "A done [[CONTINUE_DELEGATE: TB-REFUSED | target=agent:main:elsewhere]]",
    });
    await waitFor(
      async () =>
        ((await loadSessionEntryByKey(run.childSessionKey))?.continuationChainTokens ?? 0) >= 1_000,
      15_000,
    );
    await settle(200);

    const [row] = await delegateRows(run.childSessionKey, "TB-ANNOTATED");
    expect(seen).toEqual({ annotated: 1_000, foldedRows: [row?.record.recordId] });
    expect(row?.record.status).toBe("queued");
    expect(row?.state.chainTokensFold).toBe(123);
    expect((await loadSessionEntryByKey(run.childSessionKey))?.continuationChainTokens).toBe(1_000);
  });

  it("folds B chain-cost through C's real election path with authoritative transcript, and refuses with election_unresolved when transcript is missing", async () => {
    // (a) Positive production-shaped control: real SQLite state + agent stores + real SessionManager
    // transcript + recorded child usage (1_000 tokens) folds chain cost and dispatches once.
    const okRun = await spawnRunA(true);
    await upsertSessionEntryCore(
      {
        sessionKey: okRun.childSessionKey,
        agentId: "main",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      },
      { inputTokens: 600, outputTokens: 400 },
    );
    await endRun({
      runId: okRun.runA,
      sessionKey: okRun.childSessionKey,
      startedAt: okRun.startedAt,
      endedAt: Date.now(),
      text: "A done [[CONTINUE_DELEGATE: TB-PROD-CHAIN-COST]]",
    });
    await waitFor(() => dispatchesOf("TB-PROD-CHAIN-COST") > 0, 15_000);
    await waitFor(
      async () =>
        ((await loadSessionEntryByKey(okRun.childSessionKey))?.continuationChainTokens ?? 0) >=
        1_000,
      15_000,
    );
    await settle(200);
    expect(dispatchesOf("TB-PROD-CHAIN-COST")).toBe(1);
    expect((await loadSessionEntryByKey(okRun.childSessionKey))?.continuationChainTokens).toBe(
      1_000,
    );

    // (b) Negative missing-transcript control: real SQLite store with a terminal run and NO
    // transcript row must fail closed with "election_unresolved" without dispatching or folding.
    const missRun = await spawnRunA(true);
    await upsertSessionEntryCore(
      {
        sessionKey: missRun.childSessionKey,
        agentId: "main",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      },
      { inputTokens: 600, outputTokens: 400 },
    );
    const { subagentRuns } = await import("./subagents/registry/subagent-registry-memory.js");
    const missEntry = subagentRuns.get(missRun.runA)!;
    const missEndedAt = Date.now();
    subagentRuns.set(missRun.runA, {
      ...missEntry,
      execution: {
        ...missEntry.execution,
        status: "terminal",
        endedAt: missEndedAt,
        outcome: { status: "ok" },
      },
      completion: {
        required: true,
        resultText: "A done [[CONTINUE_DELEGATE: TB-MISSING-TRANSCRIPT]]",
        terminalReply: {
          disposition: "visible",
          text: "A done [[CONTINUE_DELEGATE: TB-MISSING-TRANSCRIPT]]",
        },
      },
    });
    const { runSubagentAnnounceFlow } = await import("./subagents/announce/subagent-announce.js");
    const missOutcome = await runSubagentAnnounceFlow({
      childSessionKey: missRun.childSessionKey,
      childRunId: missRun.runA,
      requesterSessionKey: rootSessionKey,
      requesterAgentId: "main",
      childAgentId: "main",
      task: missRun.task,
      timeoutMs: 10_000,
      cleanup: "keep",
      startedAt: missRun.startedAt,
      endedAt: missEndedAt,
      outcome: { status: "ok" },
      terminalReply: {
        disposition: "visible",
        text: "A done [[CONTINUE_DELEGATE: TB-MISSING-TRANSCRIPT]]",
      },
      childUsageTokens: 1_000,
    });
    expect(missOutcome).toBe("election_unresolved");
    expect(dispatchesOf("TB-MISSING-TRANSCRIPT")).toBe(0);
    expect(
      (await loadSessionEntryByKey(missRun.childSessionKey))?.continuationChainTokens ?? 0,
    ).toBe(0);
  });
});
