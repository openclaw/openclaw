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

const followUp = vi.hoisted(() => ({
  childSessionId: undefined as string | undefined,
  chainCostWriteFailsFor: undefined as string | undefined,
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
// A follow-up queued to the child runs on its session after the child's own run ended
// (upstream #214547). The session controller reports that follow-up; nothing else changes.
vi.mock("../sessions/session-controller.queries.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessions/session-controller.queries.js")>();
  return {
    ...actual,
    isSessionRunActive: (sessionId: string) =>
      sessionId === followUp.childSessionId || actual.isSessionRunActive(sessionId),
  };
});
vi.mock("../sessions/session-controller.native-runtime.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../sessions/session-controller.native-runtime.js")>();
  return {
    ...actual,
    waitForSessionRunEnd: async (sessionId: string, timeoutMs?: number | null, runId?: string) =>
      sessionId === followUp.childSessionId && runId !== undefined
        ? true
        : await actual.waitForSessionRunEnd(sessionId, timeoutMs, runId),
  };
});
// The child's chain-cost write can fail; completion then folds that cost into queued rows.
vi.mock("../config/sessions/session-accessor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions/session-accessor.js")>();
  return {
    ...actual,
    updateSessionEntry: async (...args: Parameters<typeof actual.updateSessionEntry>) => {
      const [scope, update] = args;
      if (scope.sessionKey === followUp.chainCostWriteFailsFor) {
        const probeEntry = actual.loadSessionEntry(scope) ?? {};
        const patch = await update(
          structuredClone(probeEntry) as Awaited<ReturnType<typeof actual.updateSessionEntry>> & {},
        );
        if (patch && "continuationChainTokens" in patch && !("continuationChainCount" in patch)) {
          throw new Error("child chain cost write failed");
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
import {
  type DelegateCustodyRecord,
  updateDelegateRecord,
} from "../auto-reply/continuation/delegate-flow-store.js";
import { resetDelegateStoreForTests } from "../auto-reply/continuation/delegate-store.js";
import { resetContinueDelegateTurnAdmissionForTests } from "../auto-reply/continuation/delegate-turn-admission.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { reactivateCompletedSubagentSession } from "../gateway/session-subagent-reactivation.js";
import { emitAgentEvent, resetAgentEventsForTest } from "../infra/agent-events.js";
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
import { loadSessionEntryByKey } from "./subagents/announce/subagent-announce-delivery.js";
import { listSubagentRunsForRequester } from "./subagents/registry/subagent-registry-read.js";
import { getSubagentRunByRunId } from "./subagents/registry/subagent-registry.js";
import { resetSubagentRegistryForTests } from "./subagents/registry/subagent-registry.test-helpers.js";
import { spawnSubagentDirect } from "./subagents/spawn/subagent-spawn.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";

const rootSessionKey = "agent:main:root";
const childSessionKeys: string[] = [];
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

async function delegateRows(ownerSessionKey: string) {
  return (await listCustodyRecordsForTest({ ownerSessionKey, kinds: ["delegate"] })).map(
    (record) => ({ record, state: custodyStateForTest(record) }),
  );
}

async function delegateRow(ownerSessionKey: string, task: string) {
  const rows = (await delegateRows(ownerSessionKey)).filter((row) => row.state.task === task);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

/** Gateway agent dispatches carrying this delegate's task. */
function dispatchesOf(task: string) {
  return callGatewayMock.mock.calls.filter(
    ([request]) => request.method === "agent" && JSON.stringify(request.params).includes(task),
  ).length;
}

/** Registered delegate runs, under any requester, whose task names this delegate. */
function delegateRunsOf(task: string) {
  return [rootSessionKey, ...childSessionKeys]
    .flatMap((sessionKey) => listSubagentRunsForRequester(sessionKey))
    .filter((entry) => entry.task.includes(task));
}

async function queueDelegate(
  childSessionKey: string,
  runId: string | undefined,
  task: string,
  delaySeconds?: number,
) {
  const tool = createOpenClawContinuationTools({
    config: makeConfig(),
    runSessionKey: childSessionKey,
    ...(runId ? { runId } : {}),
    drainsContinuationDelegateQueue: true,
  }).find((candidate) => candidate.name === "continue_delegate");
  if (!tool) {
    throw new Error("continue_delegate was not registered");
  }
  const result = await tool.execute(`queue-${task}`, {
    task,
    ...(delaySeconds ? { delaySeconds } : {}),
  });
  expect(result?.details).toMatchObject({ status: "scheduled" });
  return (await delegateRow(childSessionKey, task)).record;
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

describe("continuation coordination while a follow-up runs on the child", () => {
  beforeEach(async () => {
    gatewayState.runCounter = 0;
    gatewayState.waitResults.clear();
    followUp.childSessionId = undefined;
    followUp.chainCostWriteFailsFor = undefined;
    childSessionKeys.length = 0;
    callGatewayMock.mockClear();
    stateDir = mkdtempSync(join(tmpdir(), "openclaw-followup-claim-"));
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
    work: "tool" | "bracket" | "non-chain tool" | "unpersisted chain-cost tool";
    chain: boolean;
    delayedClaim?: "immediate" | "hedge";
    ownTasks: readonly string[];
  }>([
    {
      work: "tool",
      chain: true,
      delayedClaim: "immediate",
      ownTasks: ["FUC-A-TOOL", "FUC-A-LATER", "FUC-AT-A-END"],
    },
    {
      work: "tool",
      chain: true,
      delayedClaim: "hedge",
      ownTasks: ["FUC-A-TOOL", "FUC-A-LATER", "FUC-AT-A-END"],
    },
    { work: "bracket", chain: true, ownTasks: ["FUC-A-BRACKET", "FUC-AT-A-END"] },
    { work: "non-chain tool", chain: false, ownTasks: ["FUC-A-TOOL", "FUC-AT-A-END"] },
    {
      work: "unpersisted chain-cost tool",
      chain: true,
      ownTasks: ["FUC-A-TOOL", "FUC-AT-A-END"],
    },
  ])(
    "dispatches only finished run A's $work work ($delayedClaim delayed claim) while follow-up B runs, and B's on B's completion",
    async ({ work, chain, delayedClaim, ownTasks }) => {
      const followUpTasks = ["FUC-B-TOOL", "FUC-AFTER-A-END"];
      const spawnA = await spawnSubagentDirect(
        {
          task: chain ? "[continuation:chain-hop:1] run A" : "run A",
          // A quiet child's hedge records that policy on the rows it will dispatch.
          ...(work === "tool" ? { silentAnnounce: true, wakeOnReturn: true } : {}),
          drainsContinuationDelegateQueue: true,
          continuationChainState: { count: 1, startedAt: Date.now(), tokens: 0, chainId: "ab" },
        },
        { agentSessionKey: rootSessionKey, agentChannel: "discord", agentTo: "chan-root" },
      );
      if (spawnA.status !== "accepted") {
        throw new Error(`run A spawn failed: ${JSON.stringify(spawnA)}`);
      }
      const childSessionKey = spawnA.childSessionKey as string;
      childSessionKeys.push(childSessionKey);
      const runA = spawnA.runId as string;
      const runAStartedAt = getSubagentRunByRunId(runA)?.execution.startedAt ?? Date.now();

      const realNow = Date.now.bind(Date);
      let queueNow = realNow();
      const dispatchClock =
        work === "tool" ? vi.spyOn(Date, "now").mockImplementation(() => queueNow) : undefined;

      // During run A: its own tool work, then an ownerless row queued exactly at A's end.
      if (ownTasks.includes("FUC-A-TOOL")) {
        await queueDelegate(childSessionKey, runA, "FUC-A-TOOL");
      }
      const later = ownTasks.includes("FUC-A-LATER")
        ? await queueDelegate(childSessionKey, runA, "FUC-A-LATER", 3)
        : undefined;
      const atEnd = await queueDelegate(childSessionKey, undefined, "FUC-AT-A-END");
      const runAEndedAt = atEnd.createdAt;
      queueNow = runAEndedAt + 26;

      // Follow-up B runs on the child after A ended and queues its own work.
      await waitFor(() => Date.now() > runAEndedAt);
      const runB = "follow-up-run-b";
      const bTool = await queueDelegate(childSessionKey, runB, "FUC-B-TOOL");
      const afterEnd = await queueDelegate(childSessionKey, undefined, "FUC-AFTER-A-END");
      expect(bTool.createdAt).toBeGreaterThan(runAEndedAt);
      expect(afterEnd.createdAt).toBeGreaterThan(runAEndedAt);
      // B's completion folds the chain cost it could not persist into its queued rows.
      await expect(
        updateDelegateRecord({
          record: bTool as DelegateCustodyRecord,
          changes: { chainTokensFold: 77 },
        }),
      ).resolves.toMatchObject({ applied: true });
      const followUpRows = async () =>
        await Promise.all(
          followUpTasks.map(async (task) => (await delegateRow(childSessionKey, task)).record),
        );
      const followUpRowsBeforeA = await followUpRows();
      expect(custodyStateForTest(followUpRowsBeforeA[0]!).chainTokensFold).toBe(77);

      if (work === "unpersisted chain-cost tool") {
        await upsertSessionEntryCore(
          {
            sessionKey: childSessionKey,
            agentId: "main",
            storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
          },
          { inputTokens: 1_000 },
        );
        followUp.chainCostWriteFailsFor = childSessionKey;
      }
      followUp.childSessionId = (await loadSessionEntryByKey(childSessionKey))?.sessionId;
      expect(followUp.childSessionId).toBeTruthy();
      const laterDelayMs = later ? custodyStateForTest(later).delayMs : 0;
      if (typeof laterDelayMs !== "number") {
        throw new Error("Expected a numeric delay for the queued delegate");
      }
      const laterDueAt = later ? later.createdAt + laterDelayMs : 0;
      if (delayedClaim === "immediate") {
        dispatchClock!.mockImplementation(() => Math.max(realNow(), laterDueAt + 1));
      }
      await endRun({
        runId: runA,
        sessionKey: childSessionKey,
        startedAt: runAStartedAt,
        endedAt: runAEndedAt,
        text: work === "bracket" ? "A done [[CONTINUE_DELEGATE: FUC-A-BRACKET]]" : "A done",
      });
      const initialTasks =
        delayedClaim === "hedge" ? ownTasks.filter((task) => task !== "FUC-A-LATER") : ownTasks;
      await waitFor(() => initialTasks.every((task) => dispatchesOf(task) > 0), 15_000);
      await waitFor(() => getActiveGatewayRootWorkCount() === 0);
      if (delayedClaim === "hedge") {
        const queued = await delegateRow(childSessionKey, "FUC-A-LATER");
        expect(queued.record.status).toBe("queued");
        expect(queued.state).toMatchObject({ inheritedSilent: true, inheritedWake: true });
        expect(dispatchesOf("FUC-A-LATER")).toBe(0);
        expect(await followUpRows()).toEqual(followUpRowsBeforeA);
        for (const task of followUpTasks) {
          expect(dispatchesOf(task), task).toBe(0);
        }
        dispatchClock!.mockImplementation(() => Math.max(realNow(), laterDueAt + 1));
        await waitFor(() => dispatchesOf("FUC-A-LATER") > 0, 15_000);
      }
      await waitFor(() => getActiveGatewayRootWorkCount() === 0);

      for (const task of ownTasks) {
        expect(dispatchesOf(task), task).toBe(1);
        expect((await delegateRow(childSessionKey, task)).state.originRunId, task).toBe(
          task === "FUC-AT-A-END" ? undefined : runA,
        );
      }
      if (work === "bracket") {
        expect(
          (await delegateRow(childSessionKey, "FUC-A-BRACKET")).record.createdAt,
        ).toBeGreaterThan(runAEndedAt);
      }
      if (work === "tool") {
        const admitted = delegateRunsOf("FUC-A-LATER");
        expect(admitted).toHaveLength(1);
        expect(getSubagentRunByRunId(admitted[0]!.runId)).toMatchObject({
          silentAnnounce: true,
          wakeOnReturn: true,
          requesterTurnRunId: runA,
        });
      }
      if (work === "unpersisted chain-cost tool") {
        // A's completion folded the cost it could not persist into its own rows only.
        for (const task of ownTasks) {
          expect((await delegateRow(childSessionKey, task)).state.chainTokensFold, task).toBe(
            1_000,
          );
        }
      }
      for (const task of followUpTasks) {
        expect(dispatchesOf(task), task).toBe(0);
      }
      expect(await followUpRows()).toEqual(followUpRowsBeforeA);

      // B finishes on its own completion owner once it leaves the session.
      followUp.childSessionId = undefined;
      followUp.chainCostWriteFailsFor = undefined;
      await expect(
        reactivateCompletedSubagentSession({
          sessionKey: childSessionKey,
          runId: runB,
          task: "follow-up B",
        }),
      ).resolves.toBe(true);
      await endRun({
        runId: runB,
        sessionKey: childSessionKey,
        startedAt: getSubagentRunByRunId(runB)?.execution.startedAt ?? Date.now(),
        endedAt: Date.now(),
        text: "B done",
      });
      await waitFor(() => followUpTasks.every((task) => dispatchesOf(task) > 0), 15_000);
      await waitFor(() => getActiveGatewayRootWorkCount() === 0);

      for (const task of [...ownTasks, ...followUpTasks]) {
        expect(dispatchesOf(task), task).toBe(1);
      }
      expect(delegateRunsOf("FUC-B-TOOL").map((entry) => entry.requesterTurnRunId)).toEqual([runB]);
    },
  );
});
