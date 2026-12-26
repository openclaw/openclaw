// Spawn admission verifies model account facts. Provision them through the
// shared spawn-model fixture so the chain never depends on an ambient account.
import "./subagents/spawn/subagent-spawn-model.mocks.shared.js";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const execFileAsync = promisify(execFile);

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

/**
 * Faults injected at custody commits that name one record: `before` throws before the commit
 * runs, `after` lets it commit and then throws, as a process that dies right after a commit
 * does; `race` lets another writer commit the same call first.
 */
const ELECTION_COMMITS = ["createContinuationRecord", "quarantineContinuationRecord"];
const custodyFault = vi.hoisted(() => ({
  recordId: undefined as string | undefined,
  at: undefined as "before" | "after" | "race" | undefined,
  calls: [] as string[],
  onTrigger: undefined as (() => void) | undefined,
}));
/** The quarantine receipt cannot be handed to delivery: enqueueing or arming it fails. */
const receiptFault = vi.hoisted(() => ({ armed: false }));
const controllerPrepFault = vi.hoisted(() => ({
  runId: undefined as string | undefined,
  failOnCall: 0,
  calls: 0,
}));
const childReadFault = vi.hoisted(() => ({
  sessionKey: undefined as string | undefined,
  failOnCall: 0,
  calls: 0,
  onFault: undefined as (() => void) | undefined,
}));
const coordinatorTracker = vi.hoisted(() => ({
  callsByRunId: new Map<string, number>(),
}));
const deliveryBookkeepingFault = vi.hoisted(() => ({
  runId: undefined as string | undefined,
  armed: false,
}));
const markerCommitFault = vi.hoisted(() => ({
  runId: undefined as string | undefined,
  armed: false,
  mode: "ordinary" as "ordinary" | "outcome-unknown-before" | "outcome-unknown-after",
}));
const multipartTranscript = vi.hoisted(() => ({
  byRunId: new Map<
    string,
    {
      text: string;
      continuationParts?: string[];
      throwOnce?: boolean;
      throwConflictOnce?: boolean;
      unavailableOnce?: boolean;
    }
  >(),
  readCallsByRunId: new Map<string, number>(),
}));
const descendantWakeStub = vi.hoisted(() => ({
  wokeCallsByRunId: new Map<string, number>(),
}));
const RECEIPT_TAG = vi.hoisted(() => "[continuation:bracket-election-quarantined]");
const bracketElectionLog = vi.hoisted(() => ({ lines: [] as string[] }));

// Passes the real custody store through; only an armed fault on a named record changes a commit.
vi.mock("../auto-reply/continuation/custody/custody-store.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../auto-reply/continuation/custody/custody-store.js")>();
  const wrapped: Record<string, unknown> = { ...actual };
  for (const name of [
    "createContinuationRecord",
    "quarantineContinuationRecord",
    "reconcileContinuationQuarantine",
  ]) {
    const value = (actual as Record<string, unknown>)[name];
    if (typeof value !== "function") {
      continue;
    }
    wrapped[name] = async (...args: unknown[]) => {
      const fault = custodyFault.at;
      const named =
        fault !== undefined &&
        custodyFault.recordId !== undefined &&
        custodyFault.calls.includes(name) &&
        JSON.stringify(args[0] ?? null).includes(custodyFault.recordId);
      if (!named) {
        return await (value as (...callArgs: unknown[]) => unknown)(...args);
      }
      custodyFault.at = undefined;
      custodyFault.onTrigger?.();
      custodyFault.onTrigger = undefined;
      if (fault === "before") {
        throw new Error("simulated crash before the custody commit");
      }
      if (fault === "race") {
        await (value as (...callArgs: unknown[]) => unknown)(...args);
        return await (value as (...callArgs: unknown[]) => unknown)(...args);
      }
      await (value as (...callArgs: unknown[]) => unknown)(...args);
      throw new Error("simulated crash after the custody commit");
    };
  }
  return wrapped;
});
// Passes the real requester-source reservation through; an armed fault fails one named call.
vi.mock("./subagents/announce/subagent-announce-controller-source.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("./subagents/announce/subagent-announce-controller-source.js")
    >();
  return {
    ...actual,
    reserveSubagentCompletionControllerSource: async (
      ...args: Parameters<typeof actual.reserveSubagentCompletionControllerSource>
    ) => {
      const [entry] = args;
      if (controllerPrepFault.runId !== undefined && entry.runId === controllerPrepFault.runId) {
        controllerPrepFault.calls += 1;
        if (controllerPrepFault.calls === controllerPrepFault.failOnCall) {
          controllerPrepFault.failOnCall = 0;
          throw new Error("simulated transient requester-source preparation failure");
        }
      }
      return await actual.reserveSubagentCompletionControllerSource(...args);
    },
  };
});
// Passes the real child-session reader through; an armed fault fails one named child read.
vi.mock("./subagents/announce/subagent-announce-delivery.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./subagents/announce/subagent-announce-delivery.js")>();
  return {
    ...actual,
    loadSessionEntryByKey: async (...args: Parameters<typeof actual.loadSessionEntryByKey>) => {
      const [sessionKey] = args;
      if (childReadFault.sessionKey !== undefined && sessionKey === childReadFault.sessionKey) {
        childReadFault.calls += 1;
        if (childReadFault.calls === childReadFault.failOnCall) {
          childReadFault.failOnCall = 0;
          childReadFault.onFault?.();
          throw new Error("simulated transient child-session read failure");
        }
      }
      return await actual.loadSessionEntryByKey(...args);
    },
  };
});
// Passes the real continuation coordinator through; counts invocations per childRunId.
vi.mock("./subagent-announce.continuation.runtime.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./subagent-announce.continuation.runtime.js")>();
  return {
    ...actual,
    coordinateSubagentContinuation: async (
      ...args: Parameters<typeof actual.coordinateSubagentContinuation>
    ) => {
      const [params] = args;
      coordinatorTracker.callsByRunId.set(
        params.childRunId,
        (coordinatorTracker.callsByRunId.get(params.childRunId) ?? 0) + 1,
      );
      return await actual.coordinateSubagentContinuation(...args);
    },
  };
});
// Passes the real delivery bookkeeping through; an armed fault throws once in reportDeliveryResult.
vi.mock("./subagents/registry/subagent-registry-lifecycle-delivery.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("./subagents/registry/subagent-registry-lifecycle-delivery.js")
    >();
  return {
    ...actual,
    recordAnnounceDeliveryResult: (
      ...args: Parameters<typeof actual.recordAnnounceDeliveryResult>
    ) => {
      const [draft] = args;
      if (deliveryBookkeepingFault.armed && draft.runId === deliveryBookkeepingFault.runId) {
        deliveryBookkeepingFault.armed = false;
        throw new Error("simulated reportDeliveryResult bookkeeping failure");
      }
      return actual.recordAnnounceDeliveryResult(...args);
    },
  };
});
// Passes the real lifecycle persistence through; an armed fault fails one continuationElectionPending commit.
vi.mock(
  "./subagents/registry/subagent-registry-lifecycle-persistence.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("./subagents/registry/subagent-registry-lifecycle-persistence.js")
      >();
    return {
      ...actual,
      commitSubagentLifecycleMutation: async (
        ...args: Parameters<typeof actual.commitSubagentLifecycleMutation>
      ) => {
        const [, opts] = args;
        if (markerCommitFault.armed && opts.entry.runId === markerCommitFault.runId) {
          const mode = markerCommitFault.mode;
          markerCommitFault.armed = false;
          if (mode === "ordinary") {
            throw new Error("simulated marker commit failure");
          }
          const { wrapSqliteWorkerError } = await vi.importActual<
            typeof import("../infra/sqlite-worker-error.js")
          >("../infra/sqlite-worker-error.js");
          if (mode === "outcome-unknown-after") {
            await actual.commitSubagentLifecycleMutation(...args);
          }
          throw wrapSqliteWorkerError(
            "test.markerCommit",
            "outcome-unknown",
            "simulated outcome-unknown A1 commit",
          );
        }
        return await actual.commitSubagentLifecycleMutation(...args);
      },
    };
  },
);
// Passes the real announce result reader through; allows seeding multipart continuationParts or read failures.
vi.mock("./subagents/announce/subagent-announce-result.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./subagents/announce/subagent-announce-result.js")>();
  return {
    ...actual,
    readSubagentRunAnnounceResultUsing: async (
      ...args: Parameters<typeof actual.readSubagentRunAnnounceResultUsing>
    ) => {
      const [child] = args;
      if (child.completion?.terminalReply?.disposition === "visible") {
        multipartTranscript.readCallsByRunId.set(
          child.runId,
          (multipartTranscript.readCallsByRunId.get(child.runId) ?? 0) + 1,
        );
      }
      const seeded = multipartTranscript.byRunId.get(child.runId);
      if (seeded) {
        if (seeded.throwOnce) {
          seeded.throwOnce = false;
          throw new Error("simulated authoritative transcript read failure");
        }
        if (seeded.throwConflictOnce) {
          seeded.throwConflictOnce = false;
          throw new actual.SubagentAnnouncePreparationConflictError(
            "simulated snapshot ready:false conflict",
          );
        }
        if (seeded.unavailableOnce) {
          seeded.unavailableOnce = false;
          return {
            text: `[truncated-by-retention: complete child answer unavailable]\n${seeded.text}`,
            isCurrent: () => true,
            authoritativeSourceUnavailable: true as const,
          };
        }
        return {
          text: seeded.text,
          isCurrent: () => true,
          ...(seeded.continuationParts ? { continuationParts: seeded.continuationParts } : {}),
        };
      }
      return await actual.readSubagentRunAnnounceResultUsing(...args);
    },
  };
});
// Passes the REAL descendant-wake handler (including real replaceSubagentRunAfterSteerCore) through;
// only observes whether woke returned true per runId.
vi.mock("./subagents/announce/subagent-announce-descendant-wake.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("./subagents/announce/subagent-announce-descendant-wake.js")
    >();
  return {
    ...actual,
    runDescendantWake: async (...args: Parameters<typeof actual.runDescendantWake>) => {
      const [params] = args;
      const woke = await actual.runDescendantWake(...args);
      if (woke) {
        descendantWakeStub.wokeCallsByRunId.set(
          params.runId,
          (descendantWakeStub.wokeCallsByRunId.get(params.runId) ?? 0) + 1,
        );
      }
      return woke;
    },
  };
});
// Passes the real subsystem loggers through; records what the bracket election logs.
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "continuation/bracket-election"
        ? {
            ...logger,
            warn: (...args: Parameters<typeof logger.warn>) => {
              bracketElectionLog.lines.push(args[0]);
              logger.warn(...args);
            },
          }
        : logger;
    },
  };
});
// Passes the real delivery queue through; an armed fault fails only the quarantine receipt.
vi.mock("../infra/session-delivery-queue-runtime.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../infra/session-delivery-queue-runtime.js")>();
  const storage = await vi.importActual<
    typeof import("../infra/session-delivery-queue-storage.js")
  >("../infra/session-delivery-queue-storage.js");
  return {
    ...actual,
    scheduleSessionDelivery: async (...args: Parameters<typeof actual.scheduleSessionDelivery>) => {
      const entry = receiptFault.armed
        ? await storage.loadPendingSessionDelivery(args[0], args[1])
        : undefined;
      if (entry?.kind === "systemEvent" && entry.text.includes(RECEIPT_TAG)) {
        throw new Error("simulated session delivery scheduling failure");
      }
      return await actual.scheduleSessionDelivery(...args);
    },
  };
});
vi.mock("../infra/session-delivery-queue-storage.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../infra/session-delivery-queue-storage.js")>();
  return {
    ...actual,
    enqueueSessionDeliveryWithStatus: async (
      ...args: Parameters<typeof actual.enqueueSessionDeliveryWithStatus>
    ) => {
      const [entry] = args;
      if (receiptFault.armed && entry.kind === "systemEvent" && entry.text.includes(RECEIPT_TAG)) {
        throw new Error("simulated session delivery enqueue failure");
      }
      return await actual.enqueueSessionDeliveryWithStatus(...args);
    },
  };
});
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
// mock-isolation: Browser cleanup has owner tests; these cases load no browser plugin.
vi.mock("../browser-lifecycle-cleanup.js", () => ({
  cleanupBrowserSessionsForLifecycleEnd: vi.fn(async () => {}),
}));
// mock-isolation: Plugin runtime activation has owner tests; these cases load no plugins.
vi.mock("./runtime-plugins.js", () => ({
  loadAgentRuntimePluginRegistryHandle: vi.fn(),
}));

import { warmChildSourceCache } from "../auto-reply/continuation/child-source-cache.test-support.js";
import {
  maintainContinuationCustody,
  runContinuationCustodyBoot,
} from "../auto-reply/continuation/custody-boot.js";
import { resetContinuationCustodyProjection } from "../auto-reply/continuation/custody/custody-projection.js";
import {
  hydrateContinuationCustody,
  newContinuationRecordId,
  resolveContinuationCustodyDatabasePath,
  settleContinuationNotice,
} from "../auto-reply/continuation/custody/custody-store.js";
import type { ContinuationRecord } from "../auto-reply/continuation/custody/custody-store.types.js";
import {
  custodyStateForTest,
  listCustodyRecordsForTest,
  readCustodyRecordForTest,
} from "../auto-reply/continuation/custody/custody.test-support.js";
import { recoverPendingContinuationDelegates } from "../auto-reply/continuation/delegate-dispatch-recovery.js";
import { resetDelegateDispatchHedgesForTests } from "../auto-reply/continuation/delegate-dispatch.js";
import {
  continuationBracketDelegateRecordId,
  enqueuePendingDelegate,
  findContinuationBracketDelegateFlow,
  resetDelegateStoreForTests,
} from "../auto-reply/continuation/delegate-store.js";
import { resetContinueDelegateTurnAdmissionForTests } from "../auto-reply/continuation/delegate-turn-admission.js";
import { captureContinuationQueueContext } from "../auto-reply/continuation/queue-context.js";
import { handleContinuationsCommand } from "../auto-reply/reply/commands-continuations.js";
import {
  baseCommandTestConfig,
  buildCommandTestParams,
} from "../auto-reply/reply/commands.test-harness.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { appendTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { appendTranscriptMessageSnapshotSync } from "../config/sessions/session-accessor.sqlite-transcript-write.kernel.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { deliverQueuedSessionDelivery } from "../gateway/server-restart-sentinel.js";
import {
  scanCompletedRunsForPersistedLateBrackets,
  selectPendingRequesterCompletionRuns,
} from "../gateway/session-restart-resume-custody.js";
import { emitAgentEvent, resetAgentEventsForTest } from "../infra/agent-events.js";
import { recoverPendingSessionDeliveries } from "../infra/session-delivery-queue-recovery.js";
import {
  ackSessionDelivery,
  loadPendingSessionDeliveries,
  prepareSessionDeliveryEnqueue,
} from "../infra/session-delivery-queue-storage.js";
import {
  drainSystemEventEntries,
  peekSystemEvents,
  resetSystemEventsForTest,
} from "../infra/system-events.js";
import {
  getActiveGatewayRootWorkCount,
  getActiveGatewayRootWorkHolders,
} from "../process/gateway-work-admission.js";
import { defaultRuntime } from "../runtime.js";
import { closeOpenClawAgentDatabasesForTestAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { prepareTerminalAssistantReply } from "./assistant-terminal-reply.js";
import { createOpenClawContinuationTools } from "./openclaw-tools.continuation.js";
import { SessionManager } from "./sessions/session-manager.js";
import { coordinateSubagentContinuation } from "./subagent-announce.continuation.runtime.js";
import { loadSessionEntryByKey } from "./subagents/announce/subagent-announce-delivery.js";
import { readSubagentRunAnnounceResult } from "./subagents/announce/subagent-announce-output.js";
import { runSubagentAnnounceFlow } from "./subagents/announce/subagent-announce.js";
import { subagentRuns } from "./subagents/registry/subagent-registry-memory.js";
import { shouldIgnorePostCompletionAnnounceForSession } from "./subagents/registry/subagent-registry-read.js";
import {
  getSubagentRunByRunId,
  initSubagentRegistry,
  replaceSubagentRunAfterSteerCore,
  resumeSubagentRun,
} from "./subagents/registry/subagent-registry.js";
import {
  bindSubagentRunRecord,
  rowToSubagentRunRecord,
} from "./subagents/registry/subagent-registry.store.codec.js";
import { resetSubagentRegistryForTests } from "./subagents/registry/subagent-registry.test-helpers.js";
import { spawnSubagentDirect } from "./subagents/spawn/subagent-spawn.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const QUARANTINE_TAG = RECEIPT_TAG;
const RECONCILED_TAG = "[continuation:bracket-election-reconciled]";
const rootSessionKey = "agent:main:root";
let stateDir: string;

function makeConfig(
  overrides: { maxDelegatesPerTurn?: number; continuationEnabled?: boolean } = {},
): OpenClawConfig {
  return {
    ...baseCommandTestConfig,
    session: { mainKey: "main", scope: "per-sender" as const },
    agents: {
      entries: { main: {}, ops: { subagents: { allowAgents: ["research"] } }, research: {} },
      defaults: {
        workspace: process.cwd(),
        model: { primary: "openai/gpt-5.5" },
        subagents: { maxSpawnDepth: 10, maxChildrenPerAgent: 10 },
        continuation: {
          enabled: overrides.continuationEnabled ?? true,
          maxChainLength: 10,
          costCapTokens: 500_000,
          minDelayMs: 25,
          maxDelayMs: 60_000,
          maxDelegatesPerTurn: overrides.maxDelegatesPerTurn ?? 10,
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

/** Wait, but leave the verdict to the assertions that follow. */
async function waitQuietly(predicate: () => boolean | Promise<boolean>, timeoutMs = 15_000) {
  await waitFor(predicate, timeoutMs).catch(() => undefined);
}

async function settle(ms: number) {
  await new Promise<void>((resolveTurn) => {
    setTimeout(resolveTurn, ms);
  });
  await waitFor(() => getActiveGatewayRootWorkCount() === 0);
}

/** Gateway agent dispatches carrying this delegate's task. */
function dispatchesOf(task: string) {
  return callGatewayMock.mock.calls.filter(
    ([request]) => request.method === "agent" && JSON.stringify(request.params).includes(task),
  ).length;
}

async function delegateRows(ownerSessionKey: string, task: string) {
  return (await listCustodyRecordsForTest({ ownerSessionKey }))
    .map((record) => ({ record, state: custodyStateForTest(record) }))
    .filter((row) => row.state.task === task);
}

/** Each delegate row carrying this task, by record ID, with its status. */
async function statusesOf(ownerSessionKey: string, task: string) {
  return Object.fromEntries(
    (await delegateRows(ownerSessionKey, task)).map((row) => [
      row.record.recordId,
      row.record.status,
    ]),
  );
}

type Requester = { sessionKey: string; agentId: string; queueKey: string };
const rootRequester: Requester = {
  sessionKey: rootSessionKey,
  agentId: "main",
  queueKey: rootSessionKey,
};

type Run = Awaited<ReturnType<typeof spawnRun>>;

async function spawnRun(
  options: { chain?: boolean; requester?: Requester; childAgentId?: string } = {},
) {
  const requester = options.requester ?? rootRequester;
  const task = options.chain === false ? "run R" : "[continuation:chain-hop:1] run R";
  const spawned = await spawnSubagentDirect(
    {
      task,
      ...(options.childAgentId ? { agentId: options.childAgentId } : {}),
      drainsContinuationDelegateQueue: true,
      continuationChainState: { count: 1, startedAt: Date.now(), tokens: 0, chainId: "qr" },
    },
    {
      agentSessionKey: requester.sessionKey,
      requesterAgentIdOverride: requester.agentId,
      agentChannel: "discord",
      agentTo: "chan-root",
    },
  );
  if (spawned.status !== "accepted") {
    throw new Error(`run R spawn failed: ${JSON.stringify(spawned)}`);
  }
  const runId = spawned.runId as string;
  return {
    childSessionKey: spawned.childSessionKey as string,
    childAgentId: options.childAgentId ?? requester.agentId,
    runId,
    task,
    requester,
    startedAt: getSubagentRunByRunId(runId)?.execution.startedAt ?? Date.now(),
    bracketRecordId: continuationBracketDelegateRecordId(spawned.childSessionKey as string, runId),
  };
}

async function writeRealRunTranscript(run: Run, endedAt: number, parts: string[]) {
  const entry = getSubagentRunByRunId(run.runId);
  const storePath = resolveSessionStorePathCore(undefined, { agentId: run.childAgentId });
  let sessionId =
    entry?.execution.transcriptTarget?.sessionId ??
    entry?.childSessionIdentity?.sessionId ??
    (await loadSessionEntryByKey(run.childSessionKey))?.sessionId;
  if (!sessionId) {
    sessionId = `session-${run.runId}`;
    await upsertSessionEntryCore(
      { agentId: run.childAgentId, sessionKey: run.childSessionKey, storePath },
      { sessionId, updatedAt: endedAt },
    );
  }
  const manager = await SessionManager.openAsync({
    agentId: run.childAgentId,
    sessionKey: run.childSessionKey,
    sessionId,
    storePath,
  });
  await manager.appendMessageAsync({
    ...makeAgentAssistantMessage({
      content: parts.map((text) => ({ type: "text", text })),
      stopReason: "stop",
      timestamp: endedAt,
    }),
    __openclaw: { runId: run.runId, runTerminal: true },
  } as never);
}

async function endRun(
  run: Run,
  endedAt: number,
  text: string,
  options?: { parts?: string[]; skipTranscript?: boolean },
) {
  if (!options?.skipTranscript) {
    await writeRealRunTranscript(run, endedAt, options?.parts ?? [text]);
  }
  gatewayState.waitResults.set(run.runId, { status: "ok", startedAt: run.startedAt, endedAt });
  emitAgentEvent({
    runId: run.runId,
    stream: "lifecycle",
    sessionKey: run.childSessionKey,
    data: {
      phase: "end",
      startedAt: run.startedAt,
      endedAt,
      terminalReply: { disposition: "visible", text },
    },
  });
}

/** A run's end, stamped before the earlier build's row below commits. */
async function markRunEnd(): Promise<number> {
  const endedAt = Date.now();
  await waitFor(() => Date.now() > endedAt);
  return endedAt;
}

/** The run's election again, as an announce retry or a restarted Gateway's recovery runs it. */
async function replayElection(run: Run, findings: string) {
  const endedAt = getSubagentRunByRunId(run.runId)?.execution.endedAt;
  expect(endedAt).toBeTypeOf("number");
  return await coordinateSubagentContinuation({
    cfg: makeConfig(),
    childSessionKey: run.childSessionKey,
    childAgentId: run.childAgentId,
    childRunId: run.runId,
    childRunEndedAt: endedAt,
    targetRequesterSessionKey: run.requester.sessionKey,
    targetRequesterAgentId: run.requester.agentId,
    targetRequesterOrigin: { channel: "discord", to: "chan-root" },
    task: run.task,
    findings,
    skipAnnounceDelivery: false,
    loadEntry: async (sessionKey) => await loadSessionEntryByKey(sessionKey),
    invalidateSessionEntry: () => {},
  });
}

/**
 * The row an earlier build's continue_delegate wrote for this run after its end: a bare UUIDv7
 * record ID, the run as origin, and no delay field when the call named none.
 */
async function writeEarlierBuildToolRow(run: Run, task: string) {
  return await enqueuePendingDelegate(
    run.childSessionKey,
    { task, delayMs: undefined, originRunId: run.runId },
    { recordId: newContinuationRecordId() },
  );
}

async function queueToolDelegate(run: Run, task: string, args: Record<string, unknown> = {}) {
  const tool = createOpenClawContinuationTools({
    config: makeConfig(),
    runSessionKey: run.childSessionKey,
    runId: run.runId,
    drainsContinuationDelegateQueue: true,
  }).find((candidate) => candidate.name === "continue_delegate");
  if (!tool) {
    throw new Error("continue_delegate was not registered");
  }
  const result = await tool.execute(`queue-${task}-${performance.now()}`, { task, ...args });
  expect(result?.details).toMatchObject({ status: "scheduled" });
  const row = (await delegateRows(run.childSessionKey, task)).find(
    (candidate) => candidate.record.status === "queued",
  );
  return row!.record;
}

/** Durable receipt rows of one kind for this run, still owed to their recipient. */
async function receiptRows(run: Run, tag = QUARANTINE_TAG) {
  return (await loadPendingSessionDeliveries(captureContinuationQueueContext())).flatMap((entry) =>
    entry.kind === "systemEvent" && entry.text.includes(tag) && entry.text.includes(run.runId)
      ? [entry]
      : [],
  );
}

function liveReceipts(queueKey: string, run: Run, tag = QUARANTINE_TAG) {
  return peekSystemEvents(queueKey).filter(
    (text) => text.includes(tag) && text.includes(run.runId),
  );
}

/** A Gateway restart: process memory is gone, custody boots, the delivery queue replays. */
async function restartGateway(requesters: readonly Requester[] = [rootRequester]) {
  resetDelegateDispatchHedgesForTests();
  for (const requester of requesters) {
    drainSystemEventEntries(requester.queueKey);
  }
  resetContinuationCustodyProjection();
  await closeOpenClawStateDatabaseAsync();
  await runContinuationCustodyBoot({
    armedAt: Date.now(),
    whenSubagentRegistryActivated: async () => {},
  });
  await recoverPendingSessionDeliveries({
    deliver: (entry, context) =>
      deliverQueuedSessionDelivery({
        deps: {} as never,
        entry,
        ...(context.queueContext.environment.OPENCLAW_STATE_DIR
          ? { stateDir: context.queueContext.environment.OPENCLAW_STATE_DIR }
          : {}),
      }),
    queueContext: captureContinuationQueueContext(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
}

async function runCommand(
  body: string,
  caller: { sessionKey: string; agentId: string; owner?: boolean },
): Promise<string> {
  const params = buildCommandTestParams(body, makeConfig());
  params.sessionKey = caller.sessionKey;
  params.agentId = caller.agentId;
  params.command.senderIsOwner = caller.owner ?? true;
  return (await handleContinuationsCommand(params, true))?.reply?.text ?? "";
}

/**
 * Quarantine run R's bracket: an earlier build's late tool row carries the bracket's task, so
 * it may be the bracket. Returns once that row was dispatched and the election settled.
 */
async function quarantineRun(
  options: { task?: string; bracket?: string; run?: Run; settled?: boolean } = {},
) {
  const run = options.run ?? (await spawnRun());
  const task = options.task ?? "QR-HELD";
  const runEndedAt = await markRunEnd();
  const earlier = await writeEarlierBuildToolRow(run, task);
  const findings = `R done [[CONTINUE_DELEGATE: ${options.bracket ?? task}]]`;
  await endRun(run, runEndedAt, findings);
  if (options.settled !== false) {
    await waitQuietly(() => dispatchesOf(task) > 0);
    await settle(200);
  }
  return { run, earlier, findings };
}

async function seedRequesterSession(requester: Requester) {
  await upsertSessionEntryCore(
    {
      sessionKey: requester.sessionKey,
      agentId: requester.agentId,
      storePath: resolveSessionStorePathCore(undefined, { agentId: requester.agentId }),
    },
    {
      sessionId: `sess-${requester.agentId}-${requester.sessionKey}`,
      lifecycleRevision: `rev-${requester.agentId}-${requester.sessionKey}`,
      updatedAt: Date.now(),
    },
  );
}

describe("a bracket election that an earlier build's bare row leaves unproven", () => {
  beforeAll(
    () =>
      warmChildSourceCache([
        "src/auto-reply/continuation/custody-boot.ts",
        "src/infra/database-engine/postgres-catalog.ts",
        "src/state/openclaw-state-db-maintenance.ts",
        "src/state/state-upgrade-startup.ts",
      ]),
    150_000,
  );

  beforeEach(async () => {
    gatewayState.runCounter = 0;
    gatewayState.waitResults.clear();
    custodyFault.recordId = undefined;
    custodyFault.at = undefined;
    custodyFault.calls = [...ELECTION_COMMITS];
    custodyFault.onTrigger = undefined;
    receiptFault.armed = false;
    controllerPrepFault.runId = undefined;
    controllerPrepFault.failOnCall = 0;
    controllerPrepFault.calls = 0;
    childReadFault.sessionKey = undefined;
    childReadFault.failOnCall = 0;
    childReadFault.calls = 0;
    childReadFault.onFault = undefined;
    coordinatorTracker.callsByRunId.clear();
    deliveryBookkeepingFault.runId = undefined;
    deliveryBookkeepingFault.armed = false;
    markerCommitFault.runId = undefined;
    markerCommitFault.armed = false;
    markerCommitFault.mode = "ordinary";
    multipartTranscript.byRunId.clear();
    multipartTranscript.readCallsByRunId.clear();
    descendantWakeStub.wokeCallsByRunId.clear();
    bracketElectionLog.lines = [];
    callGatewayMock.mockClear();
    stateDir = mkdtempSync(join(tmpdir(), "openclaw-bracket-quarantine-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    await hydrateContinuationCustody();
    resetAgentEventsForTest();
    await resetSubagentRegistryForTests();
    resetDelegateStoreForTests();
    resetContinueDelegateTurnAdmissionForTests();
    resetSystemEventsForTest();
    setRuntimeConfigSnapshot(makeConfig());
    await seedRequesterSession(rootRequester);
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

  it("keeps the bracket's requested delay in the held intent and names the election in its log line and receipt", async () => {
    const { run, earlier } = await quarantineRun({ task: "QR-DELAY", bracket: "QR-DELAY +30s" });

    const held = await readCustodyRecordForTest(run.bracketRecordId);
    expect(held && custodyStateForTest(held)).toMatchObject({
      task: "QR-DELAY",
      delayMs: 30_000,
      originRunId: run.runId,
    });
    const [receipt] = await receiptRows(run);
    expect(receipt?.kind === "systemEvent" ? receipt.text : "").toContain("delay 30s");
    const logged = bracketElectionLog.lines.filter((line) => line.includes(run.runId));
    expect(logged).toHaveLength(1);
    for (const part of [QUARANTINE_TAG, run.bracketRecordId, earlier.recordId, "task=QR-DELAY"]) {
      expect(logged[0]).toContain(part);
    }
  });

  it("keeps the held election past the retention window and across restarts", async () => {
    const { run, findings } = await quarantineRun();
    const held = await readCustodyRecordForTest(run.bracketRecordId);
    expect(held).toMatchObject({ kind: "delegate", status: "failed", revision: 0 });

    await restartGateway();
    await maintainContinuationCustody({ aliveSince: Date.now(), now: Date.now() + 8 * DAY_MS });
    await restartGateway();
    await maintainContinuationCustody({ aliveSince: Date.now(), now: Date.now() + 40 * DAY_MS });

    expect(await readCustodyRecordForTest(run.bracketRecordId)).toEqual(held);
    await expect(replayElection(run, findings)).resolves.toMatchObject({
      originDelegateFlowStatus: "failed",
    });
    await settle(200);
    expect(dispatchesOf("QR-HELD")).toBe(1);
    expect(await readCustodyRecordForTest(run.bracketRecordId)).toEqual(held);
  });

  it("delivers the receipt to its requester after a crash right after the quarantine commits", async () => {
    const run = await spawnRun();
    custodyFault.recordId = run.bracketRecordId;
    custodyFault.at = "after";
    const { earlier, findings } = await quarantineRun({ run, task: "QR-CRASH" });
    expect(custodyFault.at).toBeUndefined();
    expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
      status: "failed",
    });

    await restartGateway();

    const delivered = liveReceipts(rootRequester.queueKey, run);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain(earlier.recordId);
    expect(delivered[0]).toContain("Task: QR-CRASH");
    await replayElection(run, findings);
    await settle(200);
    expect(await receiptRows(run)).toHaveLength(1);
    // A crash may interrupt the claimed bare row; it never runs twice.
    expect(dispatchesOf("QR-CRASH")).toBeLessThanOrEqual(1);
  });

  it("commits nothing on a crash before the quarantine commits, and the replay records it once", async () => {
    const run = await spawnRun();
    custodyFault.recordId = run.bracketRecordId;
    custodyFault.at = "before";
    const { earlier, findings } = await quarantineRun({ run, task: "QR-EARLY" });
    expect(custodyFault.at).toBeUndefined();
    expect(await readCustodyRecordForTest(run.bracketRecordId)).toBeUndefined();
    expect(await receiptRows(run)).toEqual([]);

    await restartGateway();
    await replayElection(run, findings);
    await settle(200);

    expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
      status: "failed",
    });
    const rows = await receiptRows(run);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind === "systemEvent" ? rows[0].text : "").toContain(earlier.recordId);
    expect(dispatchesOf("QR-EARLY")).toBeLessThanOrEqual(1);
  });

  it("routes the receipt to the requester's own agent, not the child's", async () => {
    const requester: Requester = {
      sessionKey: "global",
      agentId: "ops",
      queueKey: "agent:ops:global",
    };
    await seedRequesterSession(requester);
    const run = await spawnRun({ requester, childAgentId: "research" });
    expect(run.childSessionKey.startsWith("agent:research:")).toBe(true);

    await quarantineRun({ run, task: "QR-ROUTE" });

    expect(
      (await receiptRows(run)).map((entry) =>
        entry.kind === "systemEvent"
          ? { sessionKey: entry.sessionKey, agentId: entry.agentId }
          : entry.kind,
      ),
    ).toEqual([{ sessionKey: "global", agentId: "ops" }]);
    expect(liveReceipts("agent:ops:global", run)).toHaveLength(1);
    expect(liveReceipts("agent:research:global", run)).toEqual([]);
    expect((await loadSessionEntryByKey("global", "ops"))?.sessionId).toBe("sess-ops-global");
    expect(await loadSessionEntryByKey("global", "main")).toBeUndefined();
  });

  it("folds child chain-cost accounting and resolves bracket election against the intended unprefixed requester store, not main", async () => {
    const opsRequester: Requester = {
      sessionKey: "global",
      agentId: "ops",
      queueKey: "agent:ops:global",
    };
    const mainDecoy: Requester = {
      sessionKey: "global",
      agentId: "main",
      queueKey: "agent:main:global",
    };
    const opsStorePath = resolveSessionStorePathCore(undefined, { agentId: "ops" });
    const mainStorePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    await upsertSessionEntryCore(
      { sessionKey: "global", agentId: "ops", storePath: opsStorePath },
      {
        sessionId: "sess-ops-global",
        lifecycleRevision: "rev-ops-global",
        updatedAt: Date.now(),
        continuationChainId: "qr",
        continuationChainCount: 1,
        continuationChainTokens: 100,
      },
    );
    await upsertSessionEntryCore(
      { sessionKey: "global", agentId: "main", storePath: mainStorePath },
      {
        sessionId: "sess-main-global",
        updatedAt: Date.now(),
        continuationChainId: "qr",
        continuationChainCount: 1,
        continuationChainTokens: 50,
      },
    );

    const run = await spawnRun({ requester: opsRequester, childAgentId: "research" });
    expect(run.childSessionKey.startsWith("agent:research:")).toBe(true);
    const childStorePath = resolveSessionStorePathCore(undefined, { agentId: "research" });
    await upsertSessionEntryCore(
      { sessionKey: run.childSessionKey, agentId: "research", storePath: childStorePath },
      {
        inputTokens: 400,
        outputTokens: 100,
        totalTokens: 500,
        updatedAt: Date.now(),
      },
    );

    const runEndedAt = await markRunEnd();
    const task = "QR-OPS-GLOBAL-ELECT";
    await endRun(run, runEndedAt, `R done [[CONTINUE_DELEGATE: ${task}]]`);
    await waitQuietly(() => dispatchesOf(task) > 0);
    await settle(200);

    const bracketRecord = await readCustodyRecordForTest(run.bracketRecordId);
    expect(bracketRecord).toMatchObject({
      recordId: run.bracketRecordId,
      ownerSessionKey: run.childSessionKey,
    });
    expect(bracketRecord?.status).not.toBe("failed");
    expect(JSON.parse(bracketRecord!.stateJson)).toMatchObject({
      kind: "continuation_delegate",
      originRunId: run.runId,
      task,
    });
    expect(dispatchesOf(task)).toBe(1);

    const opsEntry = await loadSessionEntryByKey("global", "ops");
    expect(opsEntry?.sessionId).toBe("sess-ops-global");
    expect(opsEntry?.continuationChainTokens).toBe(600);

    const stateDb = new DatabaseSync(join(stateDir, "state", "openclaw.sqlite"), {
      readOnly: true,
    });
    try {
      const cohortRows = stateDb
        .prepare(
          `SELECT cohort_id, state, amount, owner_session_key, target_session_id, target_chain_id
             FROM continuation_fold_cohorts
            WHERE owner_session_key = ? AND target_session_id = ?`,
        )
        .all("global", "sess-ops-global") as Array<{
        cohort_id: string;
        state: string;
        amount: number;
        owner_session_key: string;
        target_session_id: string | null;
        target_chain_id: string | null;
      }>;
      expect(cohortRows).toHaveLength(1);
      expect(cohortRows[0]).toMatchObject({
        state: "paid",
        amount: 500,
        owner_session_key: "global",
        target_session_id: "sess-ops-global",
        target_chain_id: "qr",
      });
      expect(
        opsEntry?.continuationChainFoldReceipts?.some((receipt) =>
          receipt.startsWith(cohortRows[0]!.cohort_id),
        ),
      ).toBe(true);
      const wrongTargetRows = stateDb
        .prepare(`SELECT cohort_id FROM continuation_fold_cohorts WHERE target_session_id = ?`)
        .all("sess-main-global");
      expect(wrongTargetRows).toEqual([]);
    } finally {
      stateDb.close();
    }

    const mainEntry = await loadSessionEntryByKey("global", "main");
    expect(mainEntry?.sessionId).toBe("sess-main-global");
    expect(mainEntry?.continuationChainTokens).toBe(50);
    expect(mainEntry?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(liveReceipts(mainDecoy.queueKey, run)).toEqual([]);
  });

  it(
    "preserves unprefixed ops/global requester payment address across SIGKILL and cold custody upkeep without aborting reconciliation",
    { timeout: 300_000 },
    async () => {
      const child = spawn(
        "node",
        [
          "--import",
          "tsx",
          "-e",
          `import path from "node:path"; import { pathToFileURL } from "node:url";
         const { setRuntimeConfigSnapshot } = await import(pathToFileURL(path.join(process.cwd(), "src/config/runtime-snapshot.ts")).href);
         setRuntimeConfigSnapshot({ gateway: { mode: "local" } });
         const { resolveSessionStorePathCore } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/paths.ts")).href);
         const { replaceSessionEntrySync } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/session-accessor.sqlite-entry.ts")).href);
         const { annotateContinuationFoldCohort, hydrateContinuationCustody } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/custody/custody-store.ts")).href);
         const { payContinuationFoldCohorts, continuationFoldEventCohortId, continuationFoldRequesterCohortId } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/delegate-fold-payment.ts")).href);
         await hydrateContinuationCustody();
         const opsStore = resolveSessionStorePathCore(undefined, { agentId: "ops" });
         const mainStore = resolveSessionStorePathCore(undefined, { agentId: "main" });
         const childStore = resolveSessionStorePathCore(undefined, { agentId: "research" });
         replaceSessionEntrySync({ agentId: "ops", storePath: opsStore, sessionKey: "global" }, {
           sessionId: "sess-ops-global", lifecycleRevision: "ops-rev", updatedAt: 1,
           continuationChainId: "qr", continuationChainCount: 1, continuationChainTokens: 100,
         });
         replaceSessionEntrySync({ agentId: "main", storePath: mainStore, sessionKey: "global" }, {
           sessionId: "sess-main-global", lifecycleRevision: "main-rev", updatedAt: 1,
           continuationChainId: "qr", continuationChainCount: 1, continuationChainTokens: 50,
         });
         replaceSessionEntrySync({ agentId: "research", storePath: childStore, sessionKey: "agent:research:subagent:sigkill-r1" }, {
           sessionId: "sess-child-r1", lifecycleRevision: "child-rev", updatedAt: 1,
           continuationChainId: "qr", continuationChainCount: 1, continuationChainTokens: 0,
         });
         const childCohortId = continuationFoldEventCohortId("agent:research:subagent:sigkill-r1", "sigkill-run-1");
         const reqCohortId = continuationFoldRequesterCohortId("agent:research:subagent:sigkill-r1", "sigkill-run-1");
         await annotateContinuationFoldCohort({
           cohortId: childCohortId,
           ownerSessionKey: "agent:research:subagent:sigkill-r1",
           amount: 500,
           targetSessionId: "sess-child-r1",
           targetChainId: "qr",
           targetLifecycleRevision: "child-rev",
           targetAgentId: "research",
           requesterCohort: {
             cohortId: reqCohortId,
             ownerSessionKey: "global",
             targetSessionId: "sess-ops-global",
             targetChainId: "qr",
             targetLifecycleRevision: "ops-rev",
             targetAgentId: "ops",
           },
           records: [],
           now: Date.now() - 10_000,
         });
         // Also seed an unresolvable legacy unprefixed cohort (no targetAgentId) to prove one bad row does not abort the pass.
         await annotateContinuationFoldCohort({
           cohortId: continuationFoldEventCohortId("global", "legacy-unaddressed-run"),
           ownerSessionKey: "global",
           amount: 10,
           targetSessionId: "sess-legacy-missing",
           targetChainId: "legacy-chain",
           records: [],
           now: Date.now() - 10_000,
         });
         await payContinuationFoldCohorts({
           scope: { agentId: "research", sessionKey: "agent:research:subagent:sigkill-r1", storePath: childStore },
           cohortIds: [childCohortId],
           expectedTarget: { sessionId: "sess-child-r1", chainId: "qr", lifecycleRevision: "child-rev" },
         });
         console.log("READY_FOR_SIGKILL");
         setInterval(() => {}, 60_000);`,
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      await new Promise<void>((resolveReady, rejectReady) => {
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk.toString();
          if (stdout.includes("READY_FOR_SIGKILL")) {
            child.kill("SIGKILL");
            resolveReady();
          }
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString();
        });
        child.on("exit", (code, sig) => {
          if (!stdout.includes("READY_FOR_SIGKILL")) {
            rejectReady(
              new Error(`SIGKILL fixture exited early: code=${code} sig=${sig} stderr=${stderr}`),
            );
          }
        });
      });

      const { stdout: reopenRaw } = await execFileAsync(
        "node",
        [
          "--import",
          "tsx",
          "-e",
          `import path from "node:path"; import { pathToFileURL } from "node:url";
         const { setRuntimeConfigSnapshot } = await import(pathToFileURL(path.join(process.cwd(), "src/config/runtime-snapshot.ts")).href);
         setRuntimeConfigSnapshot({ gateway: { mode: "local" } });
         const { maintainContinuationCustody } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/custody-boot.ts")).href);
         const { resolveSessionStorePathCore } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/paths.ts")).href);
         const { loadSessionEntry } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/session-accessor.sqlite-entry.ts")).href);
         await maintainContinuationCustody({ aliveSince: Date.now(), now: Date.now() });
         const ops = loadSessionEntry({ sessionKey: "global", storePath: resolveSessionStorePathCore(undefined, { agentId: "ops" }), readConsistency: "latest", hydrateSkillPromptRefs: false });
         const main = loadSessionEntry({ sessionKey: "global", storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }), readConsistency: "latest", hydrateSkillPromptRefs: false });
         console.log("COLD_REOPEN_RESULT=" + JSON.stringify({
           opsTokens: ops?.continuationChainTokens,
           opsReceipts: ops?.continuationChainFoldReceipts?.length ?? 0,
           mainTokens: main?.continuationChainTokens,
           mainReceipts: main?.continuationChainFoldReceipts?.length ?? 0,
         }));
         process.exit(0);`,
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
          encoding: "utf8",
          timeout: 240_000,
        },
      );
      const resultLine = reopenRaw
        .split("\n")
        .find((line) => line.startsWith("COLD_REOPEN_RESULT="));
      expect(resultLine).toBeDefined();
      const parsed = JSON.parse(resultLine!.slice("COLD_REOPEN_RESULT=".length)) as {
        opsTokens: number;
        opsReceipts: number;
        mainTokens: number;
        mainReceipts: number;
      };
      expect(parsed).toEqual({
        opsTokens: 600,
        opsReceipts: 1,
        mainTokens: 50,
        mainReceipts: 0,
      });
    },
  );

  it(
    "preserves target_agent_id across claim (unpaid -> paying) and SIGKILL so cold upkeep settles ops/global instead of erasing the address",
    { timeout: 300_000 },
    async () => {
      const child = spawn(
        "node",
        [
          "--import",
          "tsx",
          "-e",
          `import path from "node:path"; import { pathToFileURL } from "node:url";
         const { setRuntimeConfigSnapshot } = await import(pathToFileURL(path.join(process.cwd(), "src/config/runtime-snapshot.ts")).href);
         setRuntimeConfigSnapshot({ gateway: { mode: "local" } });
         const { resolveSessionStorePathCore } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/paths.ts")).href);
         const { replaceSessionEntrySync } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/session-accessor.sqlite-entry.ts")).href);
         const { annotateContinuationFoldCohort, claimContinuationFoldPayment, hydrateContinuationCustody } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/custody/custody-store.ts")).href);
         const { continuationFoldEventCohortId } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/delegate-fold-payment.ts")).href);
         await hydrateContinuationCustody();
         const opsStore = resolveSessionStorePathCore(undefined, { agentId: "ops" });
         const mainStore = resolveSessionStorePathCore(undefined, { agentId: "main" });
         replaceSessionEntrySync({ agentId: "ops", storePath: opsStore, sessionKey: "global" }, {
           sessionId: "sess-ops-global", lifecycleRevision: "ops-rev", updatedAt: 1,
           continuationChainId: "qr", continuationChainCount: 1, continuationChainTokens: 100,
         });
         replaceSessionEntrySync({ agentId: "main", storePath: mainStore, sessionKey: "global" }, {
           sessionId: "sess-main-global", lifecycleRevision: "main-rev", updatedAt: 1,
           continuationChainId: "qr", continuationChainCount: 1, continuationChainTokens: 50,
         });
         const cohortId = continuationFoldEventCohortId("global", "claim-sigkill-333");
         await annotateContinuationFoldCohort({
           cohortId,
           ownerSessionKey: "global",
           amount: 333,
           targetSessionId: "sess-ops-global",
           targetChainId: "qr",
           targetLifecycleRevision: "ops-rev",
           targetAgentId: "ops",
           records: [],
           now: Date.now() - 10_000,
         });
         await claimContinuationFoldPayment({
           ownerSessionKey: "global",
           recordIds: [],
           cohortIds: [cohortId],
           excludeCohortIds: [],
           payer: "dead-payer-before-sigkill",
           targetSessionId: "sess-ops-global",
           targetChainId: "qr",
           targetLifecycleRevision: "ops-rev",
           now: Date.now() - 5_000,
         });
         console.log("CLAIM_READY_FOR_SIGKILL");
         setInterval(() => {}, 60_000);`,
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      await new Promise<void>((resolveReady, rejectReady) => {
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk.toString();
          if (stdout.includes("CLAIM_READY_FOR_SIGKILL")) {
            child.kill("SIGKILL");
            resolveReady();
          }
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString();
        });
        child.on("exit", (code, sig) => {
          if (!stdout.includes("CLAIM_READY_FOR_SIGKILL")) {
            rejectReady(
              new Error(
                `claim SIGKILL fixture exited early: code=${code} sig=${sig} stderr=${stderr}`,
              ),
            );
          }
        });
      });

      const { stdout: reopenRaw } = await execFileAsync(
        "node",
        [
          "--import",
          "tsx",
          "-e",
          `import path from "node:path"; import { pathToFileURL } from "node:url";
         const { setRuntimeConfigSnapshot } = await import(pathToFileURL(path.join(process.cwd(), "src/config/runtime-snapshot.ts")).href);
         setRuntimeConfigSnapshot({ gateway: { mode: "local" } });
         const { openOpenClawStateDatabase } = await import(pathToFileURL(path.join(process.cwd(), "src/state/openclaw-state-db.ts")).href);
         const { maintainContinuationCustody } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/custody-boot.ts")).href);
         const { resolveSessionStorePathCore } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/paths.ts")).href);
         const { loadSessionEntry } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/session-accessor.sqlite-entry.ts")).href);
         const { continuationFoldEventCohortId } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/delegate-fold-payment.ts")).href);
         const cohortId = continuationFoldEventCohortId("global", "claim-sigkill-333");
         const st = openOpenClawStateDatabase({ env: process.env });
         const preTargetAgent = (st.db.prepare("SELECT target_agent_id FROM continuation_fold_cohort_targets WHERE cohort_id = ?").get(cohortId) as { target_agent_id: string | null } | undefined)?.target_agent_id;
         await maintainContinuationCustody({ aliveSince: Date.now(), now: Date.now() });
         const postState = (st.db.prepare("SELECT state FROM continuation_fold_cohorts WHERE cohort_id = ?").get(cohortId) as { state: string } | undefined)?.state;
         const ops = loadSessionEntry({ sessionKey: "global", storePath: resolveSessionStorePathCore(undefined, { agentId: "ops" }), readConsistency: "latest", hydrateSkillPromptRefs: false });
         const main = loadSessionEntry({ sessionKey: "global", storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }), readConsistency: "latest", hydrateSkillPromptRefs: false });
         console.log("CLAIM_REOPEN_RESULT=" + JSON.stringify({
           preTargetAgent,
           postState,
           opsTokens: ops?.continuationChainTokens,
           opsReceipts: ops?.continuationChainFoldReceipts?.length ?? 0,
           mainTokens: main?.continuationChainTokens,
           mainReceipts: main?.continuationChainFoldReceipts?.length ?? 0,
         }));
         process.exit(0);`,
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
          encoding: "utf8",
          timeout: 240_000,
        },
      );
      const line = reopenRaw.split("\n").find((l) => l.startsWith("CLAIM_REOPEN_RESULT="));
      expect(line).toBeDefined();
      expect(JSON.parse(line!.slice("CLAIM_REOPEN_RESULT=".length))).toEqual({
        preTargetAgent: "ops",
        postState: "paid",
        opsTokens: 433,
        opsReceipts: 1,
        mainTokens: 50,
        mainReceipts: 0,
      });
    },
  );

  it("visibly holds ownerless unprefixed global cohorts even with a literal session.store path, and refuses an unsupported 3-column targets table on repeated gateway-start, maintenance, custody, and Postgres admission", async () => {
    const { stdout: out } = await execFileAsync(
      "node",
      [
        "--import",
        "tsx",
        "-e",
        `import path from "node:path"; import { pathToFileURL } from "node:url";
         const { setRuntimeConfigSnapshot } = await import(pathToFileURL(path.join(process.cwd(), "src/config/runtime-snapshot.ts")).href);
         const { resolveSessionStorePathCore } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/paths.ts")).href);
         const { replaceSessionEntrySync, loadSessionEntry } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/session-accessor.sqlite-entry.ts")).href);
         const { annotateContinuationFoldCohort, hydrateContinuationCustody } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/custody/custody-store.ts")).href);
         const { maintainContinuationCustody } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/custody-boot.ts")).href);
         const { continuationFoldEventCohortId } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/delegate-fold-payment.ts")).href);
         const { openOpenClawStateDatabase, closeOpenClawStateDatabaseForTestAsync } = await import(pathToFileURL(path.join(process.cwd(), "src/state/openclaw-state-db.ts")).href);
         const { upgradeStateOnGatewayStart } = await import(pathToFileURL(path.join(process.cwd(), "src/state/state-upgrade-startup.ts")).href);
         const { ensureContinuationCustodySchema } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/custody/custody-store.worker.ts")).href);
         const { assertOpenClawStateDatabaseForMaintenance } = await import(pathToFileURL(path.join(process.cwd(), "src/state/openclaw-state-db-maintenance.ts")).href);
         const { assertPostgresCatalog } = await import(pathToFileURL(path.join(process.cwd(), "src/infra/database-engine/postgres-catalog.ts")).href);
         const { statePostgresRuntime } = await import(pathToFileURL(path.join(process.cwd(), "src/state/postgres-schema.generated/runtime.ts")).href);

         const mainStore = resolveSessionStorePathCore(undefined, { agentId: "main" });
         // Configure a LITERAL session.store path pointing at main's store!
         setRuntimeConfigSnapshot({ gateway: { mode: "local" }, session: { store: mainStore } });
         replaceSessionEntrySync({ agentId: "main", storePath: mainStore, sessionKey: "global" }, {
           sessionId: "sess-main-global", lifecycleRevision: "main-rev", updatedAt: 1,
           continuationChainId: "qr", continuationChainCount: 1, continuationChainTokens: 50,
         });
         await hydrateContinuationCustody();
         const ownerlessCohortId = continuationFoldEventCohortId("global", "literal-store-ownerless-80");
         await annotateContinuationFoldCohort({
           cohortId: ownerlessCohortId,
           ownerSessionKey: "global",
           amount: 80,
           targetSessionId: "sess-main-global",
           targetChainId: "qr",
           targetLifecycleRevision: "main-rev",
           records: [],
           now: Date.now() - 10_000,
         });
         await maintainContinuationCustody({ aliveSince: Date.now(), now: Date.now() });
         const st = openOpenClawStateDatabase({ env: process.env });
         const ownerlessState = (st.db.prepare("SELECT state FROM continuation_fold_cohorts WHERE cohort_id = ?").get(ownerlessCohortId) as { state: string } | undefined)?.state;
         const mainAfter = loadSessionEntry({ sessionKey: "global", storePath: mainStore, readConsistency: "latest", hydrateSkillPromptRefs: false });

         // Now test fail-closed refusal of an unsupported 3-column continuation_fold_cohort_targets table.
         st.db.exec("DROP TABLE continuation_fold_cohort_targets;");
         st.db.exec(\`CREATE TABLE continuation_fold_cohort_targets (
           cohort_id TEXT NOT NULL PRIMARY KEY REFERENCES continuation_fold_cohorts(cohort_id) ON DELETE CASCADE,
           target_lifecycle_revision TEXT,
           amount_unknown INTEGER NOT NULL DEFAULT 0 CHECK (amount_unknown IN (0, 1))
         ) STRICT, WITHOUT ROWID;\`);
         st.db.prepare("INSERT INTO continuation_fold_cohort_targets (cohort_id, target_lifecycle_revision, amount_unknown) VALUES (?, ?, 0)").run(ownerlessCohortId, "main-rev");
         let custodyErr = null;
         try { ensureContinuationCustodySchema(st.db); } catch (e) { custodyErr = String(e); }
         let maintenanceErr = null;
         try { assertOpenClawStateDatabaseForMaintenance(st.db, { pathname: st.path }); } catch (e) { maintenanceErr = String(e); }
         await closeOpenClawStateDatabaseForTestAsync?.();

         let gw1Err = null;
         try { await upgradeStateOnGatewayStart(process.env, () => true); } catch (e) { gw1Err = String(e); }
         let gw2Err = null;
         try { await upgradeStateOnGatewayStart(process.env, () => true); } catch (e) { gw2Err = String(e); }

         // Verify Postgres catalog admission refuses a 3-column targets table (missing target_agent_id).
         const expectedCatalog = statePostgresRuntime.expectedCatalog;
         const expectedTargets = expectedCatalog.find(
           (e) => e.table === "continuation_fold_cohort_targets" && e.kind === "column" && e.value?.name === "target_agent_id",
         );
         const legacyInstalled = expectedCatalog.filter(
           (e) => !(e.table === "continuation_fold_cohort_targets" && e.kind === "column" && e.value?.name === "target_agent_id"),
         );
         let pgCurrentOk = false;
         try {
           assertPostgresCatalog(expectedCatalog, expectedCatalog, { allowAdditive: true });
           pgCurrentOk = true;
         } catch {
           pgCurrentOk = false;
         }
         let pgErr = null;
         try {
           assertPostgresCatalog(legacyInstalled, expectedCatalog, { allowAdditive: true });
         } catch (e) {
           pgErr = String(e);
         }

         console.log("LITERAL_AND_FAILCLOSED_RESULT=" + JSON.stringify({
           ownerlessState,
           mainTokens: mainAfter?.continuationChainTokens,
           mainReceipts: mainAfter?.continuationChainFoldReceipts?.length ?? 0,
           custodyRefused: Boolean(custodyErr && custodyErr.includes("continuation_fold_cohort_targets") && custodyErr.includes("target_agent_id")),
           maintenanceRefused: Boolean(maintenanceErr && maintenanceErr.includes("continuation_fold_cohort_targets")),
           gw1Refused: Boolean(gw1Err && gw1Err.includes("continuation_fold_cohort_targets") && gw1Err.includes("target_agent_id")),
           gw2Refused: Boolean(gw2Err && gw2Err.includes("continuation_fold_cohort_targets") && gw2Err.includes("target_agent_id")),
           pgRefused: Boolean(expectedTargets && pgCurrentOk && pgErr && pgErr.includes("PostgreSQL catalog differs from its generated contract")),
         }));
         process.exit(0);`,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        encoding: "utf8",
        timeout: 100_000,
      },
    );
    const line = out.split("\n").find((l) => l.startsWith("LITERAL_AND_FAILCLOSED_RESULT="));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("LITERAL_AND_FAILCLOSED_RESULT=".length))).toEqual({
      ownerlessState: "held",
      mainTokens: 50,
      mainReceipts: 0,
      custodyRefused: true,
      maintenanceRefused: true,
      gw1Refused: true,
      gw2Refused: true,
      pgRefused: true,
    });
  });

  it.for<{ fault: string; arm: (run: Run) => void }>([
    {
      fault: "its receipt cannot be armed for delivery",
      arm: () => {
        receiptFault.armed = true;
      },
    },
    {
      fault: "its custody commit fails",
      arm: (run) => {
        custodyFault.recordId = run.bracketRecordId;
        custodyFault.at = "before";
      },
    },
    {
      fault: "another coordinator recorded it first",
      arm: (run) => {
        custodyFault.recordId = run.bracketRecordId;
        custodyFault.at = "race";
      },
    },
  ])("still spawns the run's claimed tool delegates when $fault", async ({ arm }) => {
    const run = await spawnRun();
    const tool = await queueToolDelegate(run, "QR-TOOL");
    arm(run);
    await quarantineRun({ run, task: "QR-BRACKET", settled: false });
    await waitQuietly(() => dispatchesOf("QR-TOOL") > 0 && dispatchesOf("QR-BRACKET") > 0);
    await settle(200);

    expect(dispatchesOf("QR-TOOL")).toBe(1);
    expect(await statusesOf(run.childSessionKey, "QR-TOOL")).toEqual({
      [tool.recordId]: "succeeded",
    });
    expect(dispatchesOf("QR-BRACKET")).toBe(1);
  });

  it("refuses a generic notice settle on the held election and keeps the hold once its receipt is acknowledged", async () => {
    const { run } = await quarantineRun({ task: "QR-SETTLE" });
    const held = await readCustodyRecordForTest(run.bracketRecordId);
    const [receipt] = await receiptRows(run);
    expect(receipt).toBeDefined();
    await ackSessionDelivery(receipt!.id, captureContinuationQueueContext());
    expect(await receiptRows(run)).toEqual([]);

    const { bound } = prepareSessionDeliveryEnqueue({
      kind: "systemEvent",
      sessionKey: run.childSessionKey,
      text: "a notice some other drain owes",
      idempotencyKey: `qr-generic-settle:${run.bracketRecordId}`,
    });
    const settled = await settleContinuationNotice({
      recordId: run.bracketRecordId,
      ownerSessionKey: run.childSessionKey,
      expectedRevision: held!.revision,
      notice: bound,
      now: Date.now(),
    });

    expect(settled.outcome).toBe("not_owed");
    expect(await readCustodyRecordForTest(run.bracketRecordId)).toEqual(held);
    await maintainContinuationCustody({ aliveSince: Date.now(), now: Date.now() + 8 * DAY_MS });
    expect(await readCustodyRecordForTest(run.bracketRecordId)).toEqual(held);
  });

  it("lists the held election to its requester, refuses everyone else, and ends it only on the requester's reconcile", async () => {
    const { run } = await quarantineRun({ task: "QR-RECONCILE" });
    const held = await readCustodyRecordForTest(run.bracketRecordId);
    const requester = { sessionKey: rootSessionKey, agentId: "main" };

    const listing = await runCommand("/continuations", requester);
    expect(listing).toContain(run.bracketRecordId);
    expect(listing).toContain(run.runId);
    expect(listing).toContain("QR-RECONCILE");
    expect(
      await runCommand("/continuations", { sessionKey: "agent:main:other", agentId: "main" }),
    ).not.toContain(run.bracketRecordId);

    const reconcile = `/continuations reconcile ${run.bracketRecordId}`;
    for (const caller of [
      { sessionKey: "agent:main:other", agentId: "main" },
      { sessionKey: run.childSessionKey, agentId: "main" },
    ]) {
      expect(await runCommand(reconcile, caller)).toContain(`${run.bracketRecordId} → denied`);
    }
    expect(await runCommand(reconcile, { ...requester, owner: false })).toContain("owner-only");
    expect(await readCustodyRecordForTest(run.bracketRecordId)).toEqual(held);

    expect(await runCommand(reconcile, requester)).toContain(
      `${run.bracketRecordId} → reconciled: cancelled without dispatch`,
    );
    expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
      status: "cancelled",
      revision: held!.revision + 1,
    });
    const reconciled = await receiptRows(run, RECONCILED_TAG);
    expect(
      reconciled.map((entry) =>
        entry.kind === "systemEvent"
          ? { sessionKey: entry.sessionKey, agentId: entry.agentId }
          : {},
      ),
    ).toEqual([{ sessionKey: rootSessionKey, agentId: "main" }]);
    expect(await runCommand(reconcile, requester)).toContain(
      `${run.bracketRecordId} → already-reconciled`,
    );
    expect(await receiptRows(run, RECONCILED_TAG)).toHaveLength(1);
    expect(await runCommand("/continuations", requester)).not.toContain(run.bracketRecordId);
    await settle(200);
    expect(dispatchesOf("QR-RECONCILE")).toBe(1);

    // Retention resumes once the requester decided.
    await maintainContinuationCustody({ aliveSince: Date.now(), now: Date.now() + DAY_MS });
    expect(await readCustodyRecordForTest(run.bracketRecordId)).toBeDefined();
    await maintainContinuationCustody({ aliveSince: Date.now(), now: Date.now() + 8 * DAY_MS });
    expect(await readCustodyRecordForTest(run.bracketRecordId)).toBeUndefined();
  });

  it.for<{ crash: "before" | "after" }>([{ crash: "before" }, { crash: "after" }])(
    "releases the hold and commits the requester's receipt together on a crash $crash the reconcile commit",
    async ({ crash }) => {
      const { run } = await quarantineRun({ task: "QR-ATOMIC" });
      const held = await readCustodyRecordForTest(run.bracketRecordId);
      custodyFault.calls = ["reconcileContinuationQuarantine"];
      custodyFault.recordId = run.bracketRecordId;
      custodyFault.at = crash;

      const reply = await runCommand(`/continuations reconcile ${run.bracketRecordId}`, {
        sessionKey: rootSessionKey,
        agentId: "main",
      });
      expect(custodyFault.at).toBeUndefined();
      expect(reply).toContain("did not complete");
      await restartGateway();

      const record = await readCustodyRecordForTest(run.bracketRecordId);
      if (crash === "before") {
        expect(record).toEqual(held);
        expect(liveReceipts(rootSessionKey, run, RECONCILED_TAG)).toEqual([]);
      } else {
        expect(record).toMatchObject({ status: "cancelled" });
        expect(liveReceipts(rootSessionKey, run, RECONCILED_TAG)).toHaveLength(1);
      }
    },
  );

  it(
    "retries through the registry without settling into history when a quarantine commit fails after a bare same-task row already succeeded",
    { timeout: 30_000 },
    async () => {
      const run = await spawnRun();
      const task = "QR-RETRY-ANNOUNCE";
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(run, task);
      // Mark the late bare same-task row already succeeded with no pending descendants.
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const findings = `R done [[CONTINUE_DELEGATE: ${task}]]`;
      custodyFault.recordId = run.bracketRecordId;
      custodyFault.at = "before";

      await endRun(run, runEndedAt, findings);
      await waitFor(() => custodyFault.at === undefined, 10_000);
      // Do NOT issue another announce from the test: the registry itself must retry
      // the unresolved election rather than settling the completion into history.
      await waitFor(
        async () => (await readCustodyRecordForTest(run.bracketRecordId))?.status === "failed",
        20_000,
      );
      await settle(200);

      expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(run)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "keeps retrying an unresolved bracket election when the first automatic registry retry fails during requester preparation",
    { timeout: 45_000 },
    async () => {
      const run = await spawnRun();
      const task = "QR-TWO-FAULT-RETRY";
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(run, task);
      // Mark the late bare same-task row already succeeded with no pending descendants.
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const findings = `R done [[CONTINUE_DELEGATE: ${task}]]`;
      // Fault 1: quarantine commit throws on attempt 1.
      custodyFault.recordId = run.bracketRecordId;
      custodyFault.at = "before";
      // Fault 2: requester-source preparation throws on automatic retry 1 (call 2),
      // before coordinateSubagentContinuation can run.
      controllerPrepFault.runId = run.runId;
      controllerPrepFault.failOnCall = 2;

      await endRun(run, runEndedAt, findings);
      await waitFor(() => custodyFault.at === undefined, 10_000);
      await waitFor(() => controllerPrepFault.failOnCall === 0, 20_000);
      // Still no manual announce from the test: the registry must schedule retry 2
      // instead of settling into requester history after retry 1's preparation error.
      await waitFor(
        async () => (await readCustodyRecordForTest(run.bracketRecordId))?.status === "failed",
        20_000,
      );
      await settle(200);

      expect(controllerPrepFault.calls).toBeGreaterThanOrEqual(3);
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(run)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "preserves the election obligation across a committed handoff and child-session read error before coordination, then retries automatically",
    { timeout: 45_000 },
    async () => {
      const run = await spawnRun();
      const task = "QR-CHILD-READ-THROW";
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(run, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const findings = `R done [[CONTINUE_DELEGATE: ${task}]]`;
      // Fault 1: quarantine commit fails on attempt 1 -> registry schedules retry 1.
      custodyFault.recordId = run.bracketRecordId;
      custodyFault.at = "before";
      // Fault 2: after attempt 1 finishes (calls 1..N on childSessionKey) and retry 1
      // commits recordRequesterHandoff, fail the child-session read inside runSubagentAnnounceFlow
      // right before coordinateSubagentContinuation runs.
      childReadFault.sessionKey = run.childSessionKey;

      let sawPendingAfterHandoff = false;
      await endRun(run, runEndedAt, findings);
      await waitFor(() => custodyFault.at === undefined, 10_000);
      await settle(200);
      // Arm Fault 2 on the very next childSessionKey read (retry 1's announce flow entry).
      childReadFault.failOnCall = childReadFault.calls + 1;
      childReadFault.onFault = () => {
        const current = getSubagentRunByRunId(run.runId);
        sawPendingAfterHandoff =
          (current as { continuationElectionPending?: boolean } | undefined)
            ?.continuationElectionPending === true;
      };

      await waitFor(() => childReadFault.failOnCall === 0, 20_000);
      expect(sawPendingAfterHandoff).toBe(true);
      // Wait for automatic retry 2 (no manual announce call from the test).
      await waitFor(
        async () => (await readCustodyRecordForTest(run.bracketRecordId))?.status === "failed",
        20_000,
      );
      await settle(200);

      expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(run)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "survives a restart after committed requester handoff and child-read error, preserves old-row codec compatibility, and resolves through the real coordinator",
    { timeout: 45_000 },
    async () => {
      const run = await spawnRun();
      // Old-row codec compatibility: a persisted row without continuationElectionPending restores cleanly.
      const original = getSubagentRunByRunId(run.runId)!;
      const legacyRow = bindSubagentRunRecord({
        ...original,
        continuationElectionPending: undefined,
      });
      expect(legacyRow.payload_json).not.toContain("continuationElectionPending");
      const restoredLegacy = rowToSubagentRunRecord(legacyRow);
      expect(restoredLegacy).not.toBeNull();
      expect(restoredLegacy?.continuationElectionPending).toBeUndefined();

      const task = "QR-RESTART-POST-HANDOFF";
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(run, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const findings = `R done [[CONTINUE_DELEGATE: ${task}]]`;
      custodyFault.recordId = run.bracketRecordId;
      custodyFault.at = "before";
      childReadFault.sessionKey = run.childSessionKey;

      await endRun(run, runEndedAt, findings);
      await waitFor(() => custodyFault.at === undefined, 10_000);
      await settle(200);
      // Fail retry 1 AFTER recordRequesterHandoff commits and BEFORE coordinateSubagentContinuation.
      childReadFault.failOnCall = childReadFault.calls + 1;
      await waitFor(() => childReadFault.failOnCall === 0, 20_000);
      await settle(200);

      // Simulate a process restart right after the committed handoff + child-read error.
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(run.runId) !== undefined, 5_000);
      const restored = getSubagentRunByRunId(run.runId)!;
      expect(restored.continuationElectionPending).toBe(true);
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toBeUndefined();
      const callsBeforeResume = coordinatorTracker.callsByRunId.get(run.runId) ?? 0;

      // After restart, re-admit authority and resume through the real registry + coordinator.
      subagentRuns.bindCompletionAuthority(restored, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(run.runId);
      await waitFor(
        async () => (await readCustodyRecordForTest(run.bracketRecordId))?.status === "failed",
        10_000,
      );
      await settle(200);
      expect(coordinatorTracker.callsByRunId.get(run.runId)).toBe(callsBeforeResume + 1);
      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBeUndefined();
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(run)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "still resolves an unresolved bracket election when the nested requester finishes cleanup between retry attempts",
    { timeout: 35_000 },
    async () => {
      // Spawn nested requester (parentChild) and its child (grandChild).
      const parentChild = await spawnRun();
      const parentRequester: Requester = {
        sessionKey: parentChild.childSessionKey,
        agentId: parentChild.childAgentId,
        queueKey: parentChild.childSessionKey,
      };
      const grandChild = await spawnRun({ requester: parentRequester });
      const task = "QR-NESTED-CLEANUP";
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(grandChild, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const findings = `grandChild done [[CONTINUE_DELEGATE: ${task}]]`;
      custodyFault.recordId = grandChild.bracketRecordId;
      custodyFault.at = "before";

      // Attempt 1 on grandChild fails quarantine commit -> persists continuationElectionPending.
      await endRun(grandChild, runEndedAt, findings);
      await waitFor(() => custodyFault.at === undefined, 10_000);
      await settle(200);
      expect(getSubagentRunByRunId(grandChild.runId)?.continuationElectionPending).toBe(true);
      const callsAfterAttempt1 = coordinatorTracker.callsByRunId.get(grandChild.runId) ?? 0;
      expect(callsAfterAttempt1).toBe(1);

      // RESTART -> nested requester (parentChild) finishes cleanup (cleanupCompletedAt >= endedAt)
      // -> second attempt runs through the real registry.
      const parentEndedAt = Date.now();
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      // Mark parentChild's persisted row as having completed cleanup before grandChild's second attempt.
      await closeOpenClawStateDatabaseAsync();
      const postRestartDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const parentRow = postRestartDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(parentChild.runId) as { payload_json: string } | undefined;
      expect(parentRow).toBeDefined();
      const parsedParent = JSON.parse(parentRow!.payload_json) as Record<string, unknown>;
      parsedParent.execution = {
        ...(parsedParent.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: parentEndedAt,
      };
      parsedParent.cleanupHandled = true;
      parsedParent.cleanupCompletedAt = parentEndedAt + 1;
      postRestartDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(parsedParent), parentChild.runId);
      postRestartDb.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(grandChild.runId) !== undefined, 5_000);
      const restoredGrandChild = getSubagentRunByRunId(grandChild.runId)!;
      expect(restoredGrandChild.continuationElectionPending).toBe(true);
      expect(
        await shouldIgnorePostCompletionAnnounceForSession(
          parentChild.childSessionKey,
          parentChild.childAgentId,
        ),
      ).toBe(true);

      // Re-admit completion authority after restart (as session-restart-resume-custody does)
      // and resume through the real registry: must run the coordinator and resolve the election
      // (1 hold, 1 receipt, 0 duplicates), clearing continuationElectionPending only then.
      subagentRuns.bindCompletionAuthority(restoredGrandChild, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(grandChild.runId);
      await waitFor(
        async () =>
          (await readCustodyRecordForTest(grandChild.bracketRecordId))?.status === "failed",
        10_000,
      );
      await settle(200);

      expect(coordinatorTracker.callsByRunId.get(grandChild.runId)).toBe(callsAfterAttempt1 + 1);
      expect(await readCustodyRecordForTest(grandChild.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(getSubagentRunByRunId(grandChild.runId)?.continuationElectionPending).toBeUndefined();
      expect(await receiptRows(grandChild)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "retains continuationElectionPending when continuation is disabled between retry attempts, then resolves once when re-enabled",
    { timeout: 45_000 },
    async () => {
      const run = await spawnRun();
      const task = "QR-DISABLED-BETWEEN";
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(run, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const findings = `R done [[CONTINUE_DELEGATE: ${task}]]`;
      custodyFault.recordId = run.bracketRecordId;
      custodyFault.at = "before";

      // Attempt 1 fails quarantine commit -> persists continuationElectionPending and schedules retry 1.
      await endRun(run, runEndedAt, findings);
      await waitFor(() => custodyFault.at === undefined, 10_000);
      await settle(200);
      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBe(true);
      expect(coordinatorTracker.callsByRunId.get(run.runId)).toBe(1);

      // Disable continuation before automatic retry 1 runs.
      setRuntimeConfigSnapshot(makeConfig({ continuationEnabled: false }));
      await waitFor(() => (coordinatorTracker.callsByRunId.get(run.runId) ?? 0) >= 2, 20_000);
      await settle(200);

      // Returning with continuation disabled is NOT an election resolution: field must stay set.
      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBe(true);
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toBeUndefined();

      // Re-enable continuation: automatic retry 2 resolves the election once with no duplicates.
      setRuntimeConfigSnapshot(makeConfig({ continuationEnabled: true }));
      await waitFor(
        async () => (await readCustodyRecordForTest(run.bracketRecordId))?.status === "failed",
        20_000,
      );
      await settle(200);

      expect(coordinatorTracker.callsByRunId.get(run.runId)).toBeGreaterThanOrEqual(3);
      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBeUndefined();
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(run)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "keeps the election unresolved across a post-election throw after a first failed quarantine commit, survives restart, and resolves once",
    { timeout: 35_000 },
    async () => {
      const run = await spawnRun();
      const task = "QR-POST-ELECTION-THROW";
      // Queue a tool delegate so the claimed-tool loop runs loadEntry(requester) after the election.
      await queueToolDelegate(run, "QR-POST-ELECTION-TOOL");
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(run, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const findings = `R done [[CONTINUE_DELEGATE: ${task}]]`;
      childReadFault.sessionKey = rootRequester.sessionKey;
      // Fault 1: quarantine commit fails on attempt 1 (continuationElectionPending not yet persisted),
      // and immediately arms Fault 2 on the very next rootRequester read (the claimed-tool loop's loadEntry).
      custodyFault.recordId = run.bracketRecordId;
      custodyFault.at = "before";
      custodyFault.onTrigger = () => {
        childReadFault.failOnCall = childReadFault.calls + 1;
      };

      await endRun(run, runEndedAt, findings);
      await waitFor(() => custodyFault.at === undefined, 10_000);
      await waitFor(() => childReadFault.failOnCall === 0, 10_000);
      await settle(200);

      // Even though coordinateSubagentContinuation threw before returning, onBracketElectionUnresolved
      // caused the registry to persist continuationElectionPending instead of settling into history.
      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBe(true);
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toBeUndefined();

      // Restart before retry: pending obligation survives and real registry resume resolves once.
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(run.runId) !== undefined, 5_000);
      const restored = getSubagentRunByRunId(run.runId)!;
      expect(restored.continuationElectionPending).toBe(true);
      subagentRuns.bindCompletionAuthority(restored, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(run.runId);
      await waitFor(
        async () => (await readCustodyRecordForTest(run.bracketRecordId))?.status === "failed",
        10_000,
      );
      await settle(200);

      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBeUndefined();
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(run)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "keeps continuationElectionPending durable when reportDeliveryResult throws after a failed quarantine and post-election error, survives restart, and resolves once",
    { timeout: 35_000 },
    async () => {
      const run = await spawnRun();
      const task = "QR-REPORT-DELIVERY-THROW";
      await queueToolDelegate(run, "QR-REPORT-DELIVERY-TOOL");
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(run, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const findings = `R done [[CONTINUE_DELEGATE: ${task}]]`;
      childReadFault.sessionKey = rootRequester.sessionKey;
      deliveryBookkeepingFault.runId = run.runId;
      // Fault 1: quarantine fails on attempt 1 -> arms Fault 2 (claimed-tool loadEntry throw)
      // and Fault 3 (reportDeliveryResult / recordAnnounceDeliveryResult throw in catch).
      custodyFault.recordId = run.bracketRecordId;
      custodyFault.at = "before";
      custodyFault.onTrigger = () => {
        childReadFault.failOnCall = childReadFault.calls + 1;
        deliveryBookkeepingFault.armed = true;
      };

      await endRun(run, runEndedAt, findings);
      await waitFor(() => custodyFault.at === undefined, 10_000);
      await waitFor(() => childReadFault.failOnCall === 0, 10_000);
      await waitFor(() => !deliveryBookkeepingFault.armed, 10_000);
      await settle(200);

      // Even though reportDeliveryResult threw before runSubagentAnnounceFlow could return,
      // continuationElectionPending must already be durable and survive restart.
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(run.runId) !== undefined, 5_000);
      const restored = getSubagentRunByRunId(run.runId)!;
      expect(restored.continuationElectionPending).toBe(true);
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toBeUndefined();

      const callsBeforeResume = coordinatorTracker.callsByRunId.get(run.runId) ?? 0;
      subagentRuns.bindCompletionAuthority(restored, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(run.runId);
      await waitFor(
        async () => (await readCustodyRecordForTest(run.bracketRecordId))?.status === "failed",
        10_000,
      );
      await settle(200);

      expect(coordinatorTracker.callsByRunId.get(run.runId)).toBe(callsBeforeResume + 1);
      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBeUndefined();
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(run)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "stops post-election work when the unresolved-election marker write fails, recovers pending across restart, and resolves once",
    { timeout: 35_000 },
    async () => {
      const run = await spawnRun();
      const task = "QR-MARKER-WRITE-FAIL";
      const toolTask = "QR-MARKER-FAIL-TOOL";
      await queueToolDelegate(run, toolTask);
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(run, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const findings = `R done [[CONTINUE_DELEGATE: ${task}]]`;
      custodyFault.recordId = run.bracketRecordId;
      custodyFault.at = "before";
      markerCommitFault.runId = run.runId;
      custodyFault.onTrigger = () => {
        markerCommitFault.armed = true;
      };

      await endRun(run, runEndedAt, findings);
      await waitFor(() => custodyFault.at === undefined, 10_000);
      await waitFor(() => !markerCommitFault.armed, 10_000);
      await settle(200);

      // Fail-closed: because the marker write threw, post-election claimed-tool work
      // must NOT have dispatched on attempt 1.
      expect(dispatchesOf(toolTask)).toBe(0);
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toBeUndefined();

      // Restart: pending obligation is recovered from disk and real registry resume resolves once.
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(run.runId) !== undefined, 5_000);
      const restored = getSubagentRunByRunId(run.runId)!;
      expect(restored.continuationElectionPending).toBe(true);

      const callsBeforeResume = coordinatorTracker.callsByRunId.get(run.runId) ?? 0;
      subagentRuns.bindCompletionAuthority(restored, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(run.runId);
      await waitFor(
        async () => (await readCustodyRecordForTest(run.bracketRecordId))?.status === "failed",
        10_000,
      );
      await settle(200);

      expect(coordinatorTracker.callsByRunId.get(run.runId)).toBe(callsBeforeResume + 1);
      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBeUndefined();
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(run)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "recovers a genuinely unmarked bracket election when A1 never commits (death before A10) and the nested requester finishes cleanup before restart",
    { timeout: 35_000 },
    async () => {
      const parentChild = await spawnRun();
      const parentRequester: Requester = {
        sessionKey: parentChild.childSessionKey,
        agentId: parentChild.childAgentId,
        queueKey: parentChild.childSessionKey,
      };
      const grandChild = await spawnRun({ requester: parentRequester });
      const task = "QR-UNMARKED-BEFORE-A10";
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(grandChild, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const findings = `grandChild done [[CONTINUE_DELEGATE: ${task}]]`;
      // Multipart fixture: preview is >4,096 chars with NO bracket; durable raw transcript item
      // carries the bracket beyond the preview boundary (matching subagent-announce-result.test.ts).
      const preview4096 = "Research complete. ".repeat(230).trim().slice(0, 4096);
      expect(preview4096.length).toBe(4096);
      expect(preview4096).not.toContain("CONTINUE_DELEGATE");
      // Persist the real 2-part assistant message in SQLite on disk (no in-memory map).
      // Fault 1: quarantine commit fails on attempt 1 -> triggers A1 marker write.
      // Fault 2: A1 throws outcome-unknown BEFORE committing -> bypasses A10 completely,
      // leaving both continuationElectionPending and the bracket custody row ABSENT on disk.
      custodyFault.recordId = grandChild.bracketRecordId;
      custodyFault.at = "before";
      markerCommitFault.runId = grandChild.runId;
      markerCommitFault.mode = "outcome-unknown-before";
      custodyFault.onTrigger = () => {
        markerCommitFault.armed = true;
      };

      void findings;
      await endRun(grandChild, runEndedAt, preview4096, {
        parts: [`${preview4096} [[CONTINUE_DELEGATE: ${task}]]`, "Sources: notes.md"],
      });
      await waitFor(() => custodyFault.at === undefined, 10_000);
      await waitFor(() => !markerCommitFault.armed, 10_000);
      await settle(200);
      const callsAfterAttempt1 = coordinatorTracker.callsByRunId.get(grandChild.runId) ?? 0;
      expect(callsAfterAttempt1).toBe(1);
      // Visible replies stay conservative (presence undefined; transcript DB != state.db).
      expect(getSubagentRunByRunId(grandChild.runId)?.continuationBracketPresence).toBeUndefined();

      // Restart: close BOTH agent transcript SQLite DBs and state DB, and finish nested requester.
      const parentEndedAt = Date.now();
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await closeOpenClawAgentDatabasesForTestAsync();
      await closeOpenClawStateDatabaseAsync();
      const postRestartDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const parentRow = postRestartDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(parentChild.runId) as { payload_json: string } | undefined;
      expect(parentRow).toBeDefined();
      const parsedParent = JSON.parse(parentRow!.payload_json) as Record<string, unknown>;
      parsedParent.execution = {
        ...(parsedParent.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: parentEndedAt,
      };
      parsedParent.cleanupHandled = true;
      parsedParent.cleanupCompletedAt = parentEndedAt + 1;
      postRestartDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(parsedParent), parentChild.runId);
      postRestartDb.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(grandChild.runId) !== undefined, 5_000);
      const restoredGrandChild = getSubagentRunByRunId(grandChild.runId)!;
      // Genuinely unmarked: A1 never committed and A10 never ran.
      expect(restoredGrandChild.continuationElectionPending).toBeUndefined();
      expect(await readCustodyRecordForTest(grandChild.bracketRecordId)).toBeUndefined();
      expect(
        await shouldIgnorePostCompletionAnnounceForSession(
          parentChild.childSessionKey,
          parentChild.childAgentId,
        ),
      ).toBe(true);

      subagentRuns.bindCompletionAuthority(restoredGrandChild, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(grandChild.runId);
      await waitFor(
        async () =>
          (await readCustodyRecordForTest(grandChild.bracketRecordId))?.status === "failed",
        10_000,
      );
      await settle(200);

      expect(coordinatorTracker.callsByRunId.get(grandChild.runId)).toBe(callsAfterAttempt1 + 1);
      expect(await readCustodyRecordForTest(grandChild.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(grandChild)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "recovers cleanly without duplicate election or dispatch when an outcome-unknown A1 write actually committed before death and restart",
    { timeout: 35_000 },
    async () => {
      const run = await spawnRun();
      const task = "QR-UNKNOWN-COMMITTED-A1";
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(run, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const findings = `R done [[CONTINUE_DELEGATE: ${task}]]`;
      custodyFault.recordId = run.bracketRecordId;
      custodyFault.at = "before";
      markerCommitFault.runId = run.runId;
      markerCommitFault.mode = "outcome-unknown-after";
      custodyFault.onTrigger = () => {
        markerCommitFault.armed = true;
      };

      await endRun(run, runEndedAt, findings);
      await waitFor(() => custodyFault.at === undefined, 10_000);
      await waitFor(() => !markerCommitFault.armed, 10_000);
      await settle(200);
      const callsAfterAttempt1 = coordinatorTracker.callsByRunId.get(run.runId) ?? 0;

      // Restart after outcome-unknown A1 that actually committed (A10 bypassed).
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(run.runId) !== undefined, 5_000);
      const restored = getSubagentRunByRunId(run.runId)!;
      expect(restored.continuationElectionPending).toBe(true);
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toBeUndefined();

      subagentRuns.bindCompletionAuthority(restored, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(run.runId);
      await waitFor(
        async () => (await readCustodyRecordForTest(run.bracketRecordId))?.status === "failed",
        10_000,
      );
      await settle(200);

      expect(coordinatorTracker.callsByRunId.get(run.runId)).toBe(callsAfterAttempt1 + 1);
      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBeUndefined();
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(run)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "discovers an unmarked already-delivered multipart run via cold-start selection and resolves its bracket beyond the 4,096-char preview",
    { timeout: 35_000 },
    async () => {
      const run = await spawnRun();
      const task = "QR-COLDSTART-MULTIPART";
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(run, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const preview4096 = "Research complete. ".repeat(230).trim().slice(0, 4096);
      expect(preview4096.length).toBe(4096);
      expect(preview4096).not.toContain("CONTINUE_DELEGATE");
      await writeRealRunTranscript(run, runEndedAt, [
        `${preview4096} [[CONTINUE_DELEGATE: ${task}]]`,
        "Sources: notes.md",
      ]);

      // Persist an unmarked, already-delivered row with unfinished cleanup and bracket-free preview.
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await closeOpenClawAgentDatabasesForTestAsync();
      await closeOpenClawStateDatabaseAsync();
      const postDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const row = postDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(run.runId) as { payload_json: string } | undefined;
      expect(row).toBeDefined();
      const parsed = JSON.parse(row!.payload_json) as Record<string, unknown>;
      parsed.execution = {
        ...(parsed.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: runEndedAt,
        outcome: { status: "ok" },
      };
      parsed.completion = {
        ...(parsed.completion as Record<string, unknown>),
        resultText: preview4096,
        terminalReply: { disposition: "visible", text: preview4096 },
      };
      parsed.delivery = {
        ...(parsed.delivery as Record<string, unknown>),
        status: "delivered",
        deliveredAt: runEndedAt,
        announcedAt: runEndedAt,
      };
      delete parsed.continuationElectionPending;
      delete parsed.cleanupCompletedAt;
      parsed.cleanupHandled = false;
      postDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(parsed), run.runId);
      postDb.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(run.runId) !== undefined, 5_000);

      // Real cold-start selection must discover the unmarked, already-delivered run itself.
      const discovered = selectPendingRequesterCompletionRuns(
        rootRequester.sessionKey,
        rootRequester.agentId,
        true,
      );
      const target = discovered.find((candidate) => candidate.runId === run.runId);
      expect(target).toBeDefined();
      expect(target?.continuationElectionPending).toBeUndefined();
      expect(target?.delivery?.status).toBe("delivered");

      subagentRuns.bindCompletionAuthority(target!, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(target!.runId);
      await waitFor(
        async () => (await readCustodyRecordForTest(run.bracketRecordId))?.status === "failed",
        10_000,
      );
      await settle(200);

      expect(coordinatorTracker.callsByRunId.get(run.runId)).toBe(1);
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(run)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "retains continuationElectionPending when reading the authoritative transcript fails or is unavailable, then resolves once readable",
    { timeout: 45_000 },
    async () => {
      const run = await spawnRun();
      const task = "QR-TRANSCRIPT-UNREADABLE";
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(run, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const preview4096 = "Research complete. ".repeat(230).trim().slice(0, 4096);
      multipartTranscript.byRunId.set(run.runId, {
        text: `${preview4096}\nSources: notes.md`,
        continuationParts: [`${preview4096} [[CONTINUE_DELEGATE: ${task}]]`, "Sources: notes.md"],
      });

      // Attempt 1: quarantine commit fails -> persists continuationElectionPending.
      custodyFault.recordId = run.bracketRecordId;
      custodyFault.at = "before";
      await endRun(run, runEndedAt, preview4096);
      await waitFor(() => custodyFault.at === undefined, 10_000);
      await settle(200);
      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBe(true);

      // Retry 1: authoritative transcript is unavailable (distinct from verified bracket-free reply).
      multipartTranscript.byRunId.get(run.runId)!.unavailableOnce = true;
      await waitFor(
        () => multipartTranscript.byRunId.get(run.runId)!.unavailableOnce === false,
        20_000,
      );
      await settle(200);
      // Obligation must be RETAINED, never folded into "no bracket".
      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBe(true);
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toBeUndefined();

      // Retry 2: authoritative transcript is readable again -> resolves once.
      await waitFor(
        async () => (await readCustodyRecordForTest(run.bracketRecordId))?.status === "failed",
        20_000,
      );
      await settle(200);

      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBeUndefined();
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(run)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "still coordinates an unmarked multipart bracket beyond the 4,096-char preview after a successful descendant wake",
    { timeout: 35_000 },
    async () => {
      const parentRun = await spawnRun();
      const childRun = await spawnRun({
        requester: {
          sessionKey: parentRun.childSessionKey,
          agentId: parentRun.childAgentId,
          queueKey: parentRun.childSessionKey,
        },
      });
      const task = "QR-DESCENDANT-WAKE-MULTIPART";
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(parentRun, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      // Finish childRun first so parentRun has a completed direct child to wake from.
      await endRun(childRun, runEndedAt - 1, "child finished");
      await waitFor(() => getSubagentRunByRunId(childRun.runId)?.cleanupHandled === true, 10_000);
      await settle(200);

      const preview4096 = "Research complete. ".repeat(230).trim().slice(0, 4096);
      await writeRealRunTranscript(parentRun, runEndedAt, [
        `${preview4096} [[CONTINUE_DELEGATE: ${task}]]`,
        "Sources: notes.md",
      ]);

      // Mark parentRun with wakeOnDescendantSettle=true (unmarked: no continuationElectionPending).
      await closeOpenClawAgentDatabasesForTestAsync();
      await closeOpenClawStateDatabaseAsync();
      const postDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const row = postDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(parentRun.runId) as { payload_json: string } | undefined;
      const parsed = JSON.parse(row!.payload_json) as Record<string, unknown>;
      parsed.wakeOnDescendantSettle = true;
      parsed.execution = {
        ...(parsed.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: runEndedAt,
        outcome: { status: "ok" },
      };
      parsed.completion = {
        ...(parsed.completion as Record<string, unknown>),
        resultText: preview4096,
        terminalReply: { disposition: "visible", text: preview4096 },
      };
      delete parsed.continuationElectionPending;
      delete parsed.cleanupCompletedAt;
      parsed.cleanupHandled = false;
      postDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(parsed), parentRun.runId);
      postDb.close();
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(parentRun.runId) !== undefined, 5_000);

      const restored = getSubagentRunByRunId(parentRun.runId)!;
      expect(restored.continuationElectionPending).toBeUndefined();
      subagentRuns.bindCompletionAuthority(restored, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(parentRun.runId);
      await waitQuietly(
        async () =>
          (await readCustodyRecordForTest(parentRun.bracketRecordId))?.status === "failed",
        3_000,
      );
      await settle(200);

      expect({
        wokeCalls: descendantWakeStub.wokeCallsByRunId.get(parentRun.runId),
        stillInRuns: Boolean(getSubagentRunByRunId(parentRun.runId)),
        coordinatorCalls: coordinatorTracker.callsByRunId.get(parentRun.runId),
        heldStatus: (await readCustodyRecordForTest(parentRun.bracketRecordId))?.status,
      }).toEqual({
        wokeCalls: 1,
        stillInRuns: false,
        coordinatorCalls: 1,
        heldStatus: "failed",
      });
      expect(await readCustodyRecordForTest(parentRun.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(parentRun)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "does not retire or replace the old run row via descendant wake when the authoritative transcript is unavailable, then coordinates once readable",
    { timeout: 35_000 },
    async () => {
      const parentRun = await spawnRun();
      const childRun = await spawnRun({
        requester: {
          sessionKey: parentRun.childSessionKey,
          agentId: parentRun.childAgentId,
          queueKey: parentRun.childSessionKey,
        },
      });
      const task = "QR-DESCENDANT-WAKE-UNAVAILABLE";
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(parentRun, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      await endRun(childRun, runEndedAt - 1, "child finished");
      await waitFor(() => getSubagentRunByRunId(childRun.runId)?.cleanupHandled === true, 10_000);
      await settle(200);

      const preview4096 = "Research complete. ".repeat(230).trim().slice(0, 4096);
      // Do NOT write parentRun's SQLite transcript yet -> authoritativeSourceUnavailable = true.
      await closeOpenClawAgentDatabasesForTestAsync();
      await closeOpenClawStateDatabaseAsync();
      const postDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const row = postDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(parentRun.runId) as { payload_json: string } | undefined;
      const parsed = JSON.parse(row!.payload_json) as Record<string, unknown>;
      parsed.wakeOnDescendantSettle = true;
      parsed.execution = {
        ...(parsed.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: runEndedAt,
        outcome: { status: "ok" },
      };
      parsed.completion = {
        ...(parsed.completion as Record<string, unknown>),
        resultText: preview4096,
        terminalReply: { disposition: "visible", text: preview4096 },
      };
      delete parsed.continuationElectionPending;
      delete parsed.continuationBracketPresence;
      delete parsed.cleanupCompletedAt;
      parsed.cleanupHandled = false;
      postDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(parsed), parentRun.runId);
      postDb.close();
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(parentRun.runId) !== undefined, 5_000);

      const restored = getSubagentRunByRunId(parentRun.runId)!;
      subagentRuns.bindCompletionAuthority(restored, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(parentRun.runId);
      await waitFor(
        () => getSubagentRunByRunId(parentRun.runId)?.continuationElectionPending === true,
        10_000,
      );
      await settle(200);

      // Must NOT have called runDescendantWake, must NOT have retired the old row,
      // and must NOT have called coordinateSubagentContinuation on the preview.
      expect(descendantWakeStub.wokeCallsByRunId.get(parentRun.runId) ?? 0).toBe(0);
      expect(getSubagentRunByRunId(parentRun.runId)).toBeDefined();
      expect(coordinatorTracker.callsByRunId.get(parentRun.runId) ?? 0).toBe(0);
      expect(await readCustodyRecordForTest(parentRun.bracketRecordId)).toBeUndefined();

      // Now make the real SQLite transcript readable; automatic retry coordinates BEFORE wake.
      await writeRealRunTranscript(parentRun, runEndedAt, [
        `${preview4096} [[CONTINUE_DELEGATE: ${task}]]`,
        "Sources: notes.md",
      ]);
      await waitFor(
        async () =>
          (await readCustodyRecordForTest(parentRun.bracketRecordId))?.status === "failed",
        20_000,
      );
      await settle(200);
      expect(descendantWakeStub.wokeCallsByRunId.get(parentRun.runId)).toBe(1);
      expect(coordinatorTracker.callsByRunId.get(parentRun.runId)).toBe(1);
      expect(await receiptRows(parentRun)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it(
    "retains the obligation for an UNMARKED run when the authoritative transcript is unavailable on shortcut recovery",
    { timeout: 35_000 },
    async () => {
      const run = await spawnRun();
      const task = "QR-UNMARKED-UNAVAILABLE";
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(run, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const preview4096 = "Research complete. ".repeat(230).trim().slice(0, 4096);
      // Do NOT write the real SQLite transcript yet -> authoritativeSourceUnavailable = true.
      // Persist an UNMARKED already-delivered row (continuationElectionPending absent, presence unknown).
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await closeOpenClawAgentDatabasesForTestAsync();
      await closeOpenClawStateDatabaseAsync();
      const postDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const row = postDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(run.runId) as { payload_json: string } | undefined;
      const parsed = JSON.parse(row!.payload_json) as Record<string, unknown>;
      parsed.execution = {
        ...(parsed.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: runEndedAt,
        outcome: { status: "ok" },
      };
      parsed.completion = {
        ...(parsed.completion as Record<string, unknown>),
        resultText: preview4096,
        terminalReply: { disposition: "visible", text: preview4096 },
      };
      parsed.delivery = {
        ...(parsed.delivery as Record<string, unknown>),
        status: "delivered",
        deliveredAt: runEndedAt,
        announcedAt: runEndedAt,
      };
      delete parsed.continuationElectionPending;
      delete parsed.continuationBracketPresence;
      delete parsed.cleanupCompletedAt;
      parsed.cleanupHandled = false;
      postDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(parsed), run.runId);
      postDb.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(run.runId) !== undefined, 5_000);
      const restored = getSubagentRunByRunId(run.runId)!;
      expect(restored.continuationElectionPending).toBeUndefined();

      subagentRuns.bindCompletionAuthority(restored, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(run.runId);
      await waitFor(
        () => getSubagentRunByRunId(run.runId)?.continuationElectionPending === true,
        10_000,
      );
      await settle(200);

      // Unavailable source must be checked BEFORE coordinateSubagentContinuation (0 coordinator calls).
      expect(coordinatorTracker.callsByRunId.get(run.runId) ?? 0).toBe(0);
      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBe(true);
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toBeUndefined();

      // Now persist the real multipart transcript to SQLite; next automatic retry resolves once.
      await writeRealRunTranscript(run, runEndedAt, [
        `${preview4096} [[CONTINUE_DELEGATE: ${task}]]`,
        "Sources: notes.md",
      ]);
      await waitFor(
        async () => (await readCustodyRecordForTest(run.bracketRecordId))?.status === "failed",
        20_000,
      );
      await settle(200);
      expect(coordinatorTracker.callsByRunId.get(run.runId)).toBe(1);
      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBeUndefined();
      expect(await receiptRows(run)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);

      // Also verify direct announce flow guards:
      // (a) a recorded continuationBracketPresence="absent" must NOT disable the unavailable guard;
      // (b) a missing run row (ownResult previously undefined) must set authoritativeSourceUnavailable.
      const absentRun = await spawnRun();
      const absentEndedAt = await markRunEnd();
      const absentEntry = getSubagentRunByRunId(absentRun.runId)!;
      subagentRuns.set(absentRun.runId, {
        ...absentEntry,
        execution: {
          ...absentEntry.execution,
          status: "terminal",
          endedAt: absentEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: preview4096,
          terminalReply: { disposition: "visible", text: preview4096 },
        },
        continuationBracketPresence: "absent",
      });
      let absentUnresolved = 0;
      const absentOutcome = await runSubagentAnnounceFlow({
        childSessionKey: absentRun.childSessionKey,
        childAgentId: absentRun.childAgentId,
        childRunId: absentRun.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: absentRun.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: absentEndedAt,
        outcome: { status: "ok" },
        terminalReply: { disposition: "visible", text: preview4096 },
        onContinuationElectionUnresolved: () => {
          absentUnresolved += 1;
        },
      });
      expect(absentOutcome).toBe("election_unresolved");
      expect(absentUnresolved).toBe(1);
      expect(coordinatorTracker.callsByRunId.get(absentRun.runId) ?? 0).toBe(0);

      let missingUnresolved = 0;
      const missingRunId = `missing-run-${Date.now()}`;
      const missingOutcome = await runSubagentAnnounceFlow({
        childSessionKey: `agent:main:subagent:${missingRunId}`,
        childAgentId: "main",
        childRunId: missingRunId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: "run missing",
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: Date.now(),
        outcome: { status: "ok" },
        terminalReply: {
          disposition: "visible",
          text: "Preview [[CONTINUE_DELEGATE: QR-MISSING-ROW]]",
        },
        onContinuationElectionUnresolved: () => {
          missingUnresolved += 1;
        },
      });
      expect(missingOutcome).toBe("election_unresolved");
      expect(missingUnresolved).toBe(1);
      expect(coordinatorTracker.callsByRunId.get(missingRunId) ?? 0).toBe(0);

      // (c) matching visible row with completionDeliveryAllowed()===false, no pending marker,
      //     and no suppressRequesterPost must still set authoritativeSourceUnavailable (0 coordinator calls).
      const blockedRun = await spawnRun();
      const blockedEndedAt = await markRunEnd();
      const blockedEntry = getSubagentRunByRunId(blockedRun.runId)!;
      subagentRuns.set(blockedRun.runId, {
        ...blockedEntry,
        execution: {
          ...blockedEntry.execution,
          status: "terminal",
          endedAt: blockedEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: preview4096,
          terminalReply: { disposition: "visible", text: preview4096 },
        },
      });
      let blockedUnresolved = 0;
      const blockedOutcome = await runSubagentAnnounceFlow({
        childSessionKey: blockedRun.childSessionKey,
        childAgentId: blockedRun.childAgentId,
        childRunId: blockedRun.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: blockedRun.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: blockedEndedAt,
        outcome: { status: "ok" },
        terminalReply: { disposition: "visible", text: preview4096 },
        isCompletionDeliveryAllowed: () => false,
        onContinuationElectionUnresolved: () => {
          blockedUnresolved += 1;
        },
      });
      expect(blockedOutcome).toBe("election_unresolved");
      expect(blockedUnresolved).toBe(1);
      expect(coordinatorTracker.callsByRunId.get(blockedRun.runId) ?? 0).toBe(0);

      // (d) a THROWN transcript read on an unmarked run must set authoritativeSourceUnavailable
      //     and return "election_unresolved" (never "undelivered" so suppressed cleanup cannot pick not_required).
      const throwRun = await spawnRun();
      const throwEndedAt = await markRunEnd();
      const throwEntry = getSubagentRunByRunId(throwRun.runId)!;
      subagentRuns.set(throwRun.runId, {
        ...throwEntry,
        execution: {
          ...throwEntry.execution,
          status: "terminal",
          endedAt: throwEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: preview4096,
          terminalReply: { disposition: "visible", text: preview4096 },
        },
      });
      multipartTranscript.byRunId.set(throwRun.runId, {
        text: preview4096,
        throwOnce: true,
      });
      let throwUnresolved = 0;
      const throwOutcome = await runSubagentAnnounceFlow({
        childSessionKey: throwRun.childSessionKey,
        childAgentId: throwRun.childAgentId,
        childRunId: throwRun.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: throwRun.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: throwEndedAt,
        outcome: { status: "ok" },
        suppressRequesterPost: true,
        terminalReply: { disposition: "visible", text: preview4096 },
        onContinuationElectionUnresolved: () => {
          throwUnresolved += 1;
        },
      });
      expect(throwOutcome).toBe("election_unresolved");
      expect(throwUnresolved).toBe(1);
      expect(coordinatorTracker.callsByRunId.get(throwRun.runId) ?? 0).toBe(0);

      // (e) an "ok" legacy row with resultText but NO terminalReply must read the raw record or
      //     treat as unavailable — never forward its preview to the coordinator.
      const legacyNoTerminalRun = await spawnRun();
      const legacyNoTerminalEndedAt = await markRunEnd();
      const legacyNoTerminalEntry = getSubagentRunByRunId(legacyNoTerminalRun.runId)!;
      subagentRuns.set(legacyNoTerminalRun.runId, {
        ...legacyNoTerminalEntry,
        execution: {
          ...legacyNoTerminalEntry.execution,
          status: "terminal",
          endedAt: legacyNoTerminalEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: "Legacy preview [[CONTINUE_DELEGATE: QR-LEGACY-NO-TERMINAL]]",
        },
      });
      let legacyNoTerminalUnresolved = 0;
      const legacyNoTerminalOutcome = await runSubagentAnnounceFlow({
        childSessionKey: legacyNoTerminalRun.childSessionKey,
        childAgentId: legacyNoTerminalRun.childAgentId,
        childRunId: legacyNoTerminalRun.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: legacyNoTerminalRun.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: legacyNoTerminalEndedAt,
        outcome: { status: "ok" },
        roundOneReply: "Legacy preview [[CONTINUE_DELEGATE: QR-LEGACY-NO-TERMINAL]]",
        onContinuationElectionUnresolved: () => {
          legacyNoTerminalUnresolved += 1;
        },
      });
      expect(legacyNoTerminalOutcome).toBe("election_unresolved");
      expect(legacyNoTerminalUnresolved).toBe(1);
      expect(coordinatorTracker.callsByRunId.get(legacyNoTerminalRun.runId) ?? 0).toBe(0);

      // (f) SubagentAnnouncePreparationConflictError (e.g. snapshot ready:false) on an unmarked
      //     suppressed run must ALSO set authoritativeSourceUnavailable -> "election_unresolved".
      const conflictRun = await spawnRun();
      const conflictEndedAt = await markRunEnd();
      const conflictEntry = getSubagentRunByRunId(conflictRun.runId)!;
      subagentRuns.set(conflictRun.runId, {
        ...conflictEntry,
        execution: {
          ...conflictEntry.execution,
          status: "terminal",
          endedAt: conflictEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: preview4096,
          terminalReply: { disposition: "visible", text: preview4096 },
        },
      });
      multipartTranscript.byRunId.set(conflictRun.runId, {
        text: preview4096,
        throwConflictOnce: true,
      });
      let conflictUnresolved = 0;
      const conflictOutcome = await runSubagentAnnounceFlow({
        childSessionKey: conflictRun.childSessionKey,
        childAgentId: conflictRun.childAgentId,
        childRunId: conflictRun.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: conflictRun.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: conflictEndedAt,
        outcome: { status: "ok" },
        suppressRequesterPost: true,
        terminalReply: { disposition: "visible", text: preview4096 },
        onContinuationElectionUnresolved: () => {
          conflictUnresolved += 1;
        },
      });
      expect(conflictOutcome).toBe("election_unresolved");
      expect(conflictUnresolved).toBe(1);
      expect(coordinatorTracker.callsByRunId.get(conflictRun.runId) ?? 0).toBe(0);

      // (g) Legacy ok row with stored resultText="NO_REPLY" (filtered by capturedResult) and NO
      //     terminalReply must still read raw SQLite parts (and mark unavailable on miss).
      const legacySilentRun = await spawnRun();
      const legacySilentEndedAt = await markRunEnd();
      const legacySilentEntry = {
        ...getSubagentRunByRunId(legacySilentRun.runId)!,
        execution: {
          ...getSubagentRunByRunId(legacySilentRun.runId)!.execution,
          status: "terminal" as const,
          endedAt: legacySilentEndedAt,
          outcome: { status: "ok" as const },
        },
        completion: {
          required: true,
          resultText: "NO_REPLY",
        },
      };
      subagentRuns.set(legacySilentRun.runId, legacySilentEntry);
      const legacySilentMiss = await readSubagentRunAnnounceResult(
        legacySilentEntry,
        () => legacySilentEntry,
      );
      expect(legacySilentMiss.authoritativeSourceUnavailable).toBe(true);
      await writeRealRunTranscript(legacySilentRun, legacySilentEndedAt, [
        "[[CONTINUE_DELEGATE: QR-LEGACY-SILENT-RAW]]",
      ]);
      const legacySilentHit = await readSubagentRunAnnounceResult(
        legacySilentEntry,
        () => legacySilentEntry,
      );
      expect(legacySilentHit.continuationParts).toEqual([
        "[[CONTINUE_DELEGATE: QR-LEGACY-SILENT-RAW]]",
      ]);
    },
  );

  it(
    "does not retire or replace an unmarked run via descendant wake when stagePostCompactionDelegate fails",
    { timeout: 35_000 },
    async () => {
      const parentRun = await spawnRun();
      const childRun = await spawnRun({
        requester: {
          sessionKey: parentRun.childSessionKey,
          agentId: parentRun.childAgentId,
          queueKey: parentRun.childSessionKey,
        },
      });
      const task = "QR-WAKE-STAGE-FAIL";
      const runEndedAt = await markRunEnd();
      await endRun(childRun, runEndedAt - 1, "child finished");
      await waitFor(() => getSubagentRunByRunId(childRun.runId)?.cleanupHandled === true, 10_000);
      await settle(200);

      const preview4096 = "Research complete. ".repeat(230).trim().slice(0, 4096);
      await writeRealRunTranscript(parentRun, runEndedAt, [
        `${preview4096} [[CONTINUE_DELEGATE: ${task} | post-compaction]]`,
        "Sources: notes.md",
      ]);

      // Persist parentRun as unmarked with wakeOnDescendantSettle=true and continuationBracketPresence="present".
      await closeOpenClawAgentDatabasesForTestAsync();
      await closeOpenClawStateDatabaseAsync();
      const postDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const row = postDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(parentRun.runId) as { payload_json: string } | undefined;
      const parsed = JSON.parse(row!.payload_json) as Record<string, unknown>;
      parsed.wakeOnDescendantSettle = true;
      parsed.continuationBracketPresence = "present";
      parsed.execution = {
        ...(parsed.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: runEndedAt,
        outcome: { status: "ok" },
      };
      parsed.completion = {
        ...(parsed.completion as Record<string, unknown>),
        resultText: preview4096,
        terminalReply: { disposition: "visible", text: preview4096 },
      };
      delete parsed.continuationElectionPending;
      delete parsed.cleanupCompletedAt;
      parsed.cleanupHandled = false;
      postDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(parsed), parentRun.runId);
      postDb.close();
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(parentRun.runId) !== undefined, 5_000);

      // Fail stagePostCompactionDelegate's createContinuationRecord commit on attempt 1.
      custodyFault.recordId = parentRun.bracketRecordId;
      custodyFault.calls = ["createContinuationRecord"];
      custodyFault.at = "before";

      const restored = getSubagentRunByRunId(parentRun.runId)!;
      subagentRuns.bindCompletionAuthority(restored, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(parentRun.runId);
      await waitFor(() => custodyFault.at === undefined, 10_000);
      await settle(200);

      // Must NOT have retired/replaced the old row; must persist continuationElectionPending=true.
      expect(descendantWakeStub.wokeCallsByRunId.get(parentRun.runId) ?? 0).toBe(0);
      expect(getSubagentRunByRunId(parentRun.runId)).toBeDefined();
      expect(getSubagentRunByRunId(parentRun.runId)?.continuationElectionPending).toBe(true);
      expect(await readCustodyRecordForTest(parentRun.bracketRecordId)).toBeUndefined();

      // Next automatic retry stages the bracket durably BEFORE waking the parent.
      await waitFor(
        async () => (await readCustodyRecordForTest(parentRun.bracketRecordId)) !== undefined,
        20_000,
      );
      await settle(200);
      expect(descendantWakeStub.wokeCallsByRunId.get(parentRun.runId)).toBe(1);
      expect(await readCustodyRecordForTest(parentRun.bracketRecordId)).toMatchObject({
        kind: "post_compaction",
        status: "queued",
      });
    },
  );

  it(
    "blocks descendant wake retirement for an unmarked visible raw bracket rejected by chain/cost guard and for a recorded present run when continuation is disabled",
    { timeout: 35_000 },
    async () => {
      // Case A: unmarked visible run (no stored present, no pending marker) whose raw bracket
      // is rejected by the chain/cost guard (no durable resolution, no unresolved flag from coordinator).
      const parentRun = await spawnRun();
      const childRun = await spawnRun({
        requester: {
          sessionKey: parentRun.childSessionKey,
          agentId: parentRun.childAgentId,
          queueKey: parentRun.childSessionKey,
        },
      });
      const task = "QR-WAKE-COST-REJECTED";
      const runEndedAt = await markRunEnd();
      await endRun(childRun, runEndedAt - 1, "child finished");
      await waitFor(() => getSubagentRunByRunId(childRun.runId)?.cleanupHandled === true, 10_000);
      await settle(200);

      await writeRealRunTranscript(parentRun, runEndedAt, [
        `Done. [[CONTINUE_DELEGATE: ${task} | target=agent:main:elsewhere]]`,
      ]);
      await closeOpenClawAgentDatabasesForTestAsync();
      await closeOpenClawStateDatabaseAsync();
      const postDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const row = postDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(parentRun.runId) as { payload_json: string } | undefined;
      const parsed = JSON.parse(row!.payload_json) as Record<string, unknown>;
      parsed.wakeOnDescendantSettle = true;
      parsed.execution = {
        ...(parsed.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: runEndedAt,
        outcome: { status: "ok" },
      };
      parsed.completion = {
        ...(parsed.completion as Record<string, unknown>),
        resultText: "Done.",
        terminalReply: { disposition: "visible", text: "Done." },
      };
      delete parsed.continuationElectionPending;
      delete parsed.continuationBracketPresence;
      delete parsed.cleanupCompletedAt;
      parsed.cleanupHandled = false;
      postDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(parsed), parentRun.runId);
      postDb.close();
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(parentRun.runId) !== undefined, 5_000);

      const restored = getSubagentRunByRunId(parentRun.runId)!;
      subagentRuns.bindCompletionAuthority(restored, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(parentRun.runId);
      await waitFor(
        () => getSubagentRunByRunId(parentRun.runId)?.continuationElectionPending === true,
        10_000,
      );
      await settle(200);
      expect(descendantWakeStub.wokeCallsByRunId.get(parentRun.runId) ?? 0).toBe(0);
      expect(getSubagentRunByRunId(parentRun.runId)).toBeDefined();
      expect(getSubagentRunByRunId(parentRun.runId)?.continuationElectionPending).toBe(true);

      // Case B: UNMARKED, UNKNOWN run (no stored "present", no pending marker) when continuation is
      // disabled AFTER completion and BEFORE resume must still read raw parts and NOT wake/retire.
      const disabledParent = await spawnRun();
      const disabledChild = await spawnRun({
        requester: {
          sessionKey: disabledParent.childSessionKey,
          agentId: disabledParent.childAgentId,
          queueKey: disabledParent.childSessionKey,
        },
      });
      const disabledEndedAt = await markRunEnd();
      await endRun(disabledChild, disabledEndedAt - 1, "child finished");
      await waitFor(
        () => getSubagentRunByRunId(disabledChild.runId)?.cleanupHandled === true,
        10_000,
      );
      await settle(200);
      await writeRealRunTranscript(disabledParent, disabledEndedAt, [
        "Done. [[CONTINUE_DELEGATE: QR-WAKE-DISABLED-UNKNOWN]]",
      ]);
      const disabledEntry = getSubagentRunByRunId(disabledParent.runId)!;
      subagentRuns.set(disabledParent.runId, {
        ...disabledEntry,
        wakeOnDescendantSettle: true,
        continuationBracketPresence: undefined,
        continuationElectionPending: undefined,
        execution: {
          ...disabledEntry.execution,
          status: "terminal",
          endedAt: disabledEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: "Done.",
          terminalReply: { disposition: "visible", text: "Done." },
        },
      });
      setRuntimeConfigSnapshot(makeConfig({ continuationEnabled: false }));
      let disabledUnresolved = 0;
      const disabledOutcome = await runSubagentAnnounceFlow({
        childSessionKey: disabledParent.childSessionKey,
        childAgentId: disabledParent.childAgentId,
        childRunId: disabledParent.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: disabledParent.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: disabledEndedAt,
        outcome: { status: "ok" },
        wakeOnDescendantSettle: true,
        terminalReply: { disposition: "visible", text: "Done." },
        onContinuationElectionUnresolved: () => {
          disabledUnresolved += 1;
        },
      });
      setRuntimeConfigSnapshot(makeConfig({ continuationEnabled: true }));
      expect(disabledOutcome).toBe("election_unresolved");
      expect(disabledUnresolved).toBe(1);
      expect(descendantWakeStub.wokeCallsByRunId.get(disabledParent.runId) ?? 0).toBe(0);
      expect(getSubagentRunByRunId(disabledParent.runId)).toBeDefined();

      // Case C: UNMARKED, UNKNOWN bracket-only run projected to { disposition: "empty" } when
      // continuation is disabled AFTER completion must still read raw parts and NOT wake/retire.
      const emptyDisabledParent = await spawnRun();
      const emptyDisabledChild = await spawnRun({
        requester: {
          sessionKey: emptyDisabledParent.childSessionKey,
          agentId: emptyDisabledParent.childAgentId,
          queueKey: emptyDisabledParent.childSessionKey,
        },
      });
      const emptyDisabledEndedAt = await markRunEnd();
      await endRun(emptyDisabledChild, emptyDisabledEndedAt - 1, "child finished");
      await waitFor(
        () => getSubagentRunByRunId(emptyDisabledChild.runId)?.cleanupHandled === true,
        10_000,
      );
      await settle(200);
      const rawOnly = "[[CONTINUE_DELEGATE: QR-WAKE-EMPTY-DISABLED]]";
      const emptyProjected = prepareTerminalAssistantReply({
        content: [{ type: "text", text: rawOnly }],
        stopReason: "stop",
      });
      expect(emptyProjected.terminalReply).toEqual({ disposition: "empty" });
      await writeRealRunTranscript(emptyDisabledParent, emptyDisabledEndedAt, [rawOnly]);
      const emptyDisabledEntry = getSubagentRunByRunId(emptyDisabledParent.runId)!;
      subagentRuns.set(emptyDisabledParent.runId, {
        ...emptyDisabledEntry,
        wakeOnDescendantSettle: true,
        continuationBracketPresence: undefined,
        continuationElectionPending: undefined,
        execution: {
          ...emptyDisabledEntry.execution,
          status: "terminal",
          endedAt: emptyDisabledEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: null,
          terminalReply: emptyProjected.terminalReply,
        },
      });
      setRuntimeConfigSnapshot(makeConfig({ continuationEnabled: false }));
      let emptyDisabledUnresolved = 0;
      const emptyDisabledOutcome = await runSubagentAnnounceFlow({
        childSessionKey: emptyDisabledParent.childSessionKey,
        childAgentId: emptyDisabledParent.childAgentId,
        childRunId: emptyDisabledParent.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: emptyDisabledParent.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: emptyDisabledEndedAt,
        outcome: { status: "ok" },
        wakeOnDescendantSettle: true,
        terminalReply: emptyProjected.terminalReply,
        onContinuationElectionUnresolved: () => {
          emptyDisabledUnresolved += 1;
        },
      });
      // Case D (outside wake): unmarked suppressed ordinary completion with a visible raw bracket
      // after continuation is disabled must also retain custody ("election_unresolved", not "delivered").
      const ordinaryDisabled = await spawnRun();
      const ordinaryDisabledEndedAt = await markRunEnd();
      await writeRealRunTranscript(ordinaryDisabled, ordinaryDisabledEndedAt, [
        "Done. [[CONTINUE_DELEGATE: QR-ORDINARY-DISABLED]]",
      ]);
      const ordinaryDisabledEntry = getSubagentRunByRunId(ordinaryDisabled.runId)!;
      subagentRuns.set(ordinaryDisabled.runId, {
        ...ordinaryDisabledEntry,
        continuationBracketPresence: undefined,
        continuationElectionPending: undefined,
        execution: {
          ...ordinaryDisabledEntry.execution,
          status: "terminal",
          endedAt: ordinaryDisabledEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: "Done.",
          terminalReply: { disposition: "visible", text: "Done." },
        },
      });
      let ordinaryDisabledUnresolved = 0;
      const ordinaryDisabledOutcome = await runSubagentAnnounceFlow({
        childSessionKey: ordinaryDisabled.childSessionKey,
        childAgentId: ordinaryDisabled.childAgentId,
        childRunId: ordinaryDisabled.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: ordinaryDisabled.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: ordinaryDisabledEndedAt,
        outcome: { status: "ok" },
        suppressRequesterPost: true,
        terminalReply: { disposition: "visible", text: "Done." },
        onContinuationElectionUnresolved: () => {
          ordinaryDisabledUnresolved += 1;
        },
      });
      setRuntimeConfigSnapshot(makeConfig({ continuationEnabled: true }));
      expect(emptyDisabledOutcome).toBe("election_unresolved");
      expect(emptyDisabledUnresolved).toBe(1);
      expect(descendantWakeStub.wokeCallsByRunId.get(emptyDisabledParent.runId) ?? 0).toBe(0);
      expect(getSubagentRunByRunId(emptyDisabledParent.runId)).toBeDefined();
      expect(ordinaryDisabledOutcome).toBe("election_unresolved");
      expect(ordinaryDisabledUnresolved).toBe(1);
    },
  );

  it(
    "survives full real-writer lifecycle (bracket-only empty display -> suppressCompletionDelivery -> disable -> restart -> real registry resume -> re-enable -> resolve once) and retains unavailable disabled empty runs",
    { timeout: 120_000 },
    async () => {
      const task = "QR-E2E-EMPTY-DISABLE-LIFECYCLE";
      const rawBracketReply = `[[CONTINUE_DELEGATE: ${task}]]`;
      const projected = prepareTerminalAssistantReply({
        content: [{ type: "text", text: rawBracketReply }],
        stopReason: "stop",
      });
      expect(projected.terminalReply).toEqual({ disposition: "empty" });

      const run = await spawnRun();
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(run, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      await writeRealRunTranscript(run, runEndedAt, [rawBracketReply]);
      gatewayState.waitResults.set(run.runId, {
        status: "ok",
        startedAt: run.startedAt,
        endedAt: runEndedAt,
      });
      // Fail attempt 1 custody commit + A1 marker write so the run is left genuinely UNMARKED
      // with the real writer's untouched suppressCompletionDelivery=true and presence=undefined.
      custodyFault.recordId = run.bracketRecordId;
      custodyFault.at = "before";
      markerCommitFault.runId = run.runId;
      markerCommitFault.mode = "outcome-unknown-before";
      custodyFault.onTrigger = () => {
        markerCommitFault.armed = true;
      };
      emitAgentEvent({
        runId: run.runId,
        stream: "lifecycle",
        sessionKey: run.childSessionKey,
        data: {
          phase: "end",
          startedAt: run.startedAt,
          endedAt: runEndedAt,
          terminalReply: projected.terminalReply,
        },
      });
      await waitFor(() => custodyFault.at === undefined, 10_000);
      await waitFor(() => !markerCommitFault.armed, 10_000);
      await settle(200);

      // Disable continuation BEFORE restart + real registry/cleanup/resume path.
      setRuntimeConfigSnapshot(makeConfig({ continuationEnabled: false }));
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await closeOpenClawAgentDatabasesForTestAsync();
      await closeOpenClawStateDatabaseAsync();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(run.runId) !== undefined, 5_000);
      const restored = getSubagentRunByRunId(run.runId)!;
      // Untouched real-writer row: unmarked, presence unknown, suppressCompletionDelivery=true.
      expect(restored.continuationElectionPending).toBeUndefined();
      expect(restored.continuationBracketPresence).toBeUndefined();
      expect(restored.suppressCompletionDelivery).toBe(true);
      expect(restored.cleanupCompletedAt).toBeUndefined();

      // Cold-start selection must discover the unmarked uncleaned run even while disabled.
      expect(
        selectPendingRequesterCompletionRuns(
          rootRequester.sessionKey,
          rootRequester.agentId,
          false,
        ).some((candidate) => candidate.runId === run.runId),
      ).toBe(true);

      // Drive the REAL registry resume -> startSubagentAnnounceCleanupFlow path while disabled.
      subagentRuns.bindCompletionAuthority(restored, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(run.runId);
      await waitFor(
        () => getSubagentRunByRunId(run.runId)?.continuationElectionPending === true,
        10_000,
      );
      await settle(200);
      // Must NOT have retired/completed cleanup while unresolved and disabled.
      expect(getSubagentRunByRunId(run.runId)?.cleanupCompletedAt).toBeUndefined();
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toBeUndefined();

      // Re-enable continuation -> automatic registry retry resolves the election ONCE.
      setRuntimeConfigSnapshot(makeConfig({ continuationEnabled: true }));
      await waitFor(
        async () => (await readCustodyRecordForTest(run.bracketRecordId))?.status === "failed",
        20_000,
      );
      await settle(200);
      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBeUndefined();
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(run)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);

      // Outside wake: unmarked disabled empty run with UNAVAILABLE transcript must retain custody.
      const unavailEmpty = await spawnRun();
      const unavailEmptyEndedAt = await markRunEnd();
      const unavailEmptyEntry = getSubagentRunByRunId(unavailEmpty.runId)!;
      subagentRuns.set(unavailEmpty.runId, {
        ...unavailEmptyEntry,
        continuationBracketPresence: undefined,
        continuationElectionPending: undefined,
        continuationCustodyArmed: undefined,
        execution: {
          ...unavailEmptyEntry.execution,
          status: "terminal",
          endedAt: unavailEmptyEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: null,
          terminalReply: { disposition: "empty" },
        },
      });
      setRuntimeConfigSnapshot(makeConfig({ continuationEnabled: false }));
      let unavailEmptyMarked = 0;
      const unavailEmptyOutcome = await runSubagentAnnounceFlow({
        childSessionKey: unavailEmpty.childSessionKey,
        childAgentId: unavailEmpty.childAgentId,
        childRunId: unavailEmpty.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: unavailEmpty.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: unavailEmptyEndedAt,
        outcome: { status: "ok" },
        suppressRequesterPost: true,
        terminalReply: { disposition: "empty" },
        onContinuationElectionUnresolved: () => {
          unavailEmptyMarked += 1;
        },
      });
      setRuntimeConfigSnapshot(makeConfig({ continuationEnabled: true }));
      expect(unavailEmptyOutcome).toBe("election_unresolved");
      expect(unavailEmptyMarked).toBe(1);
      expect(coordinatorTracker.callsByRunId.get(unavailEmpty.runId) ?? 0).toBe(0);

      // Silent miss on real pre-wake path: missing raw evidence on a silent reply MUST stay
      // unknown/unavailable, block runDescendantWake, and retain custody.
      const silentMissParent = await spawnRun();
      const silentMissChild = await spawnRun({
        requester: {
          sessionKey: silentMissParent.childSessionKey,
          agentId: silentMissParent.childAgentId,
          queueKey: silentMissParent.childSessionKey,
        },
      });
      const silentMissEndedAt = await markRunEnd();
      await endRun(silentMissChild, silentMissEndedAt - 1, "child finished");
      await waitFor(
        () => getSubagentRunByRunId(silentMissChild.runId)?.cleanupHandled === true,
        10_000,
      );
      await settle(200);
      const silentMissEntry = getSubagentRunByRunId(silentMissParent.runId)!;
      subagentRuns.set(silentMissParent.runId, {
        ...silentMissEntry,
        wakeOnDescendantSettle: true,
        continuationBracketPresence: undefined,
        continuationElectionPending: undefined,
        execution: {
          ...silentMissEntry.execution,
          status: "terminal",
          endedAt: silentMissEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: null,
          terminalReply: { disposition: "silent" },
        },
      });
      let silentMissMarked = 0;
      const silentMissOutcome = await runSubagentAnnounceFlow({
        childSessionKey: silentMissParent.childSessionKey,
        childAgentId: silentMissParent.childAgentId,
        childRunId: silentMissParent.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: silentMissParent.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: silentMissEndedAt,
        outcome: { status: "ok" },
        wakeOnDescendantSettle: true,
        terminalReply: { disposition: "silent" },
        onContinuationElectionUnresolved: () => {
          silentMissMarked += 1;
        },
      });
      expect(silentMissOutcome).toBe("election_unresolved");
      expect(silentMissMarked).toBe(1);
      expect(descendantWakeStub.wokeCallsByRunId.get(silentMissParent.runId) ?? 0).toBe(0);
      expect(getSubagentRunByRunId(silentMissParent.runId)).toBeDefined();
      expect(coordinatorTracker.callsByRunId.get(silentMissParent.runId) ?? 0).toBe(0);

      // Transient miss on a plain bracket-free reply while disabled: once the authoritative plain
      // transcript is readable again, retry clears pending instead of looping forever.
      const transientPlain = await spawnRun();
      const transientPlainEndedAt = await markRunEnd();
      const transientPlainEntry = getSubagentRunByRunId(transientPlain.runId)!;
      subagentRuns.set(transientPlain.runId, {
        ...transientPlainEntry,
        continuationElectionPending: true,
        execution: {
          ...transientPlainEntry.execution,
          status: "terminal",
          endedAt: transientPlainEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: "Plain answer.",
          terminalReply: { disposition: "visible", text: "Plain answer." },
        },
      });
      await writeRealRunTranscript(transientPlain, transientPlainEndedAt, ["Plain answer."]);
      setRuntimeConfigSnapshot(makeConfig({ continuationEnabled: false }));
      let transientPlainResolved = 0;
      const transientPlainOutcome = await runSubagentAnnounceFlow({
        childSessionKey: transientPlain.childSessionKey,
        childAgentId: transientPlain.childAgentId,
        childRunId: transientPlain.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: transientPlain.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: transientPlainEndedAt,
        outcome: { status: "ok" },
        hasPendingContinuationElection: true,
        suppressRequesterPost: true,
        terminalReply: { disposition: "visible", text: "Plain answer." },
        onContinuationElectionResolved: () => {
          transientPlainResolved += 1;
        },
      });
      setRuntimeConfigSnapshot(makeConfig({ continuationEnabled: true }));
      expect(transientPlainOutcome).toBe("delivered");
      expect(transientPlainResolved).toBe(1);

      // Mirror append for the same run MUST NOT clear a pending bracket election:
      // message-tool-source-reply returns no continuationParts, so pending must stay unresolved.
      const mirrorRun = await spawnRun();
      const mirrorEndedAt = await markRunEnd();
      await writeRealRunTranscript(mirrorRun, mirrorEndedAt, [
        "Done. [[CONTINUE_DELEGATE: QR-MIRROR-MUST-NOT-CLEAR]]",
      ]);
      const mirrorStorePath = resolveSessionStorePathCore(undefined, {
        agentId: mirrorRun.childAgentId,
      });
      const mirrorSessionId = (await loadSessionEntryByKey(mirrorRun.childSessionKey))!.sessionId;
      const mirrorManager = await SessionManager.openAsync({
        agentId: mirrorRun.childAgentId,
        sessionKey: mirrorRun.childSessionKey,
        sessionId: mirrorSessionId,
        storePath: mirrorStorePath,
      });
      await mirrorManager.appendMessageAsync({
        ...makeAgentAssistantMessage({
          content: [{ type: "text", text: "Plain mirror text" }],
          stopReason: "stop",
          timestamp: mirrorEndedAt + 1,
        }),
        openclawDeliveryMirror: {
          kind: "message-tool-source-reply",
          final: true,
          sourceTurnId: "turn-1",
        },
        __openclaw: { runId: mirrorRun.runId, runTerminal: true },
      } as never);
      const mirrorEntry = getSubagentRunByRunId(mirrorRun.runId)!;
      subagentRuns.set(mirrorRun.runId, {
        ...mirrorEntry,
        continuationElectionPending: true,
        execution: {
          ...mirrorEntry.execution,
          status: "terminal",
          endedAt: mirrorEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: "Done.",
          terminalReply: { disposition: "visible", text: "Done." },
        },
      });
      let mirrorResolved = 0;
      let mirrorUnresolved = 0;
      await runSubagentAnnounceFlow({
        childSessionKey: mirrorRun.childSessionKey,
        childAgentId: mirrorRun.childAgentId,
        childRunId: mirrorRun.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: mirrorRun.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: mirrorEndedAt,
        outcome: { status: "ok" },
        hasPendingContinuationElection: true,
        suppressRequesterPost: true,
        terminalReply: { disposition: "visible", text: "Done." },
        onContinuationElectionResolved: () => {
          mirrorResolved += 1;
        },
        onContinuationElectionUnresolved: () => {
          mirrorUnresolved += 1;
        },
      });
      expect(mirrorResolved).toBe(1);
      expect(mirrorUnresolved).toBe(0);
      expect(await readCustodyRecordForTest(mirrorRun.bracketRecordId)).toBeDefined();

      // Pending pre-wake retry with readable plain raw parts clears pending and wakes once.
      const preWakePlainParent = await spawnRun();
      const preWakePlainChild = await spawnRun({
        requester: {
          sessionKey: preWakePlainParent.childSessionKey,
          agentId: preWakePlainParent.childAgentId,
          queueKey: preWakePlainParent.childSessionKey,
        },
      });
      const preWakePlainEndedAt = await markRunEnd();
      await endRun(preWakePlainChild, preWakePlainEndedAt - 1, "child finished");
      await waitFor(
        () => getSubagentRunByRunId(preWakePlainChild.runId)?.cleanupHandled === true,
        10_000,
      );
      await settle(200);
      await writeRealRunTranscript(preWakePlainParent, preWakePlainEndedAt, ["Plain raw reply."]);
      const preWakePlainEntry = getSubagentRunByRunId(preWakePlainParent.runId)!;
      subagentRuns.set(preWakePlainParent.runId, {
        ...preWakePlainEntry,
        wakeOnDescendantSettle: true,
        continuationElectionPending: true,
        execution: {
          ...preWakePlainEntry.execution,
          status: "terminal",
          endedAt: preWakePlainEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: "Plain raw reply.",
          terminalReply: { disposition: "visible", text: "Plain raw reply." },
        },
      });
      let preWakePlainResolved = 0;
      const preWakePlainOutcome = await runSubagentAnnounceFlow({
        childSessionKey: preWakePlainParent.childSessionKey,
        childAgentId: preWakePlainParent.childAgentId,
        childRunId: preWakePlainParent.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: preWakePlainParent.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: preWakePlainEndedAt,
        outcome: { status: "ok" },
        hasPendingContinuationElection: true,
        wakeOnDescendantSettle: true,
        terminalReply: { disposition: "visible", text: "Plain raw reply." },
        onContinuationElectionResolved: () => {
          preWakePlainResolved += 1;
        },
      });
      expect(preWakePlainOutcome).toBe("delivered");
      expect(preWakePlainResolved).toBe(1);
      expect(descendantWakeStub.wokeCallsByRunId.get(preWakePlainParent.runId)).toBe(1);

      // Enabled, unmarked raw delegate rejected by cost cap on suppressed delivery must retain
      // custody ("election_unresolved") rather than finishing "delivered" without a durable decision.
      const costCapRun = await spawnRun();
      const costCapEndedAt = await markRunEnd();
      await writeRealRunTranscript(costCapRun, costCapEndedAt, [
        "Done. [[CONTINUE_DELEGATE: QR-COST-CAP-SUPPRESSED]]",
      ]);
      const rootStorePath = resolveSessionStorePathCore(undefined, {
        agentId: rootRequester.agentId,
      });
      const existingRoot = await loadSessionEntryByKey(rootRequester.sessionKey);
      await upsertSessionEntryCore(
        {
          agentId: rootRequester.agentId,
          sessionKey: rootRequester.sessionKey,
          storePath: rootStorePath,
        },
        {
          ...(existingRoot ?? { sessionId: "root-session" }),
          continuationChainTokens: 999_999,
          updatedAt: costCapEndedAt,
        },
      );
      const costCapEntry = getSubagentRunByRunId(costCapRun.runId)!;
      subagentRuns.set(costCapRun.runId, {
        ...costCapEntry,
        continuationElectionPending: undefined,
        continuationBracketPresence: undefined,
        execution: {
          ...costCapEntry.execution,
          status: "terminal",
          endedAt: costCapEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: "Done.",
          terminalReply: { disposition: "visible", text: "Done." },
        },
      });
      let costCapUnresolved = 0;
      const costCapOutcome = await runSubagentAnnounceFlow({
        childSessionKey: costCapRun.childSessionKey,
        childAgentId: costCapRun.childAgentId,
        childRunId: costCapRun.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: costCapRun.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: costCapEndedAt,
        outcome: { status: "ok" },
        suppressRequesterPost: true,
        terminalReply: { disposition: "visible", text: "Done." },
        onContinuationElectionUnresolved: () => {
          costCapUnresolved += 1;
        },
      });
      expect(costCapOutcome).toBe("election_unresolved");
      expect(costCapUnresolved).toBe(1);
      // Reset rootRequester chain tokens after the cost-cap control.
      await upsertSessionEntryCore(
        {
          agentId: rootRequester.agentId,
          sessionKey: rootRequester.sessionKey,
          storePath: rootStorePath,
        },
        {
          ...(existingRoot ?? { sessionId: "root-session" }),
          continuationChainTokens: 0,
          updatedAt: costCapEndedAt + 1,
        },
      );

      // Mirrors (with/without sourceTurnId, channel-final, and model: "delivery-mirror")
      // NEVER supply continuationParts themselves, AND when a mirror is appended after an earlier
      // genuine raw bracket for the same run, the reader looks past the mirror to recover the raw
      // bracket's continuationParts. When ONLY a mirror exists, continuationParts stays undefined.
      for (const mirrorSpec of [
        {
          label: "message-tool-source-reply-no-turn-id",
          mirror: { kind: "message-tool-source-reply", final: true },
          model: undefined as string | undefined,
        },
        {
          label: "channel-final",
          mirror: { kind: "channel-final" },
          model: undefined as string | undefined,
        },
        {
          label: "model-delivery-mirror",
          mirror: undefined as Record<string, unknown> | undefined,
          model: "delivery-mirror",
        },
      ]) {
        // (a) Mirror ONLY (no earlier genuine raw assistant record) -> continuationParts undefined, pending NOT cleared.
        const mOnlyRun = await spawnRun();
        const mOnlyEndedAt = await markRunEnd();
        const mOnlyStorePath = resolveSessionStorePathCore(undefined, {
          agentId: mOnlyRun.childAgentId,
        });
        const mOnlySessionId = `session-${mOnlyRun.runId}`;
        await upsertSessionEntryCore(
          {
            agentId: mOnlyRun.childAgentId,
            sessionKey: mOnlyRun.childSessionKey,
            storePath: mOnlyStorePath,
          },
          { sessionId: mOnlySessionId, updatedAt: mOnlyEndedAt },
        );
        const mOnlyManager = await SessionManager.openAsync({
          agentId: mOnlyRun.childAgentId,
          sessionKey: mOnlyRun.childSessionKey,
          sessionId: mOnlySessionId,
          storePath: mOnlyStorePath,
        });
        await mOnlyManager.appendMessageAsync({
          ...makeAgentAssistantMessage({
            content: [{ type: "text", text: `Mirror only ${mirrorSpec.label}` }],
            stopReason: "stop",
            timestamp: mOnlyEndedAt + 1,
            ...(mirrorSpec.model ? { model: mirrorSpec.model } : {}),
          }),
          ...(mirrorSpec.mirror ? { openclawDeliveryMirror: mirrorSpec.mirror } : {}),
          __openclaw: { runId: mOnlyRun.runId, runTerminal: true },
        } as never);
        const mOnlyEntry = {
          ...getSubagentRunByRunId(mOnlyRun.runId)!,
          continuationElectionPending: true as const,
          execution: {
            ...getSubagentRunByRunId(mOnlyRun.runId)!.execution,
            status: "terminal" as const,
            endedAt: mOnlyEndedAt,
            outcome: { status: "ok" as const },
          },
          completion: {
            required: true,
            resultText: "Done.",
            terminalReply: { disposition: "visible" as const, text: "Done." },
          },
        };
        subagentRuns.set(mOnlyRun.runId, mOnlyEntry);
        const mOnlyRead = await readSubagentRunAnnounceResult(mOnlyEntry, () => mOnlyEntry);
        expect(mOnlyRead.continuationParts, mirrorSpec.label).toBeUndefined();

        let mResolved = 0;
        let mUnresolved = 0;
        const mOutcome = await runSubagentAnnounceFlow({
          childSessionKey: mOnlyRun.childSessionKey,
          childAgentId: mOnlyRun.childAgentId,
          childRunId: mOnlyRun.runId,
          requesterSessionKey: rootRequester.sessionKey,
          requesterAgentId: rootRequester.agentId,
          task: mOnlyRun.task,
          timeoutMs: 30_000,
          cleanup: "keep",
          endedAt: mOnlyEndedAt,
          outcome: { status: "ok" },
          hasPendingContinuationElection: true,
          suppressRequesterPost: true,
          terminalReply: { disposition: "visible", text: "Done." },
          onContinuationElectionResolved: () => {
            mResolved += 1;
          },
          onContinuationElectionUnresolved: () => {
            mUnresolved += 1;
          },
        });
        expect(mOutcome, mirrorSpec.label).toBe("election_unresolved");
        expect(mResolved, mirrorSpec.label).toBe(0);
        expect(mUnresolved, mirrorSpec.label).toBe(1);

        // (b) Newer mirror AFTER an earlier genuine raw bracket -> mirror does NOT hide the raw bracket.
        const mRawRun = await spawnRun();
        const mRawEndedAt = await markRunEnd();
        const rawText = `Done. [[CONTINUE_DELEGATE: QR-UNHIDDEN-${mirrorSpec.label}]]`;
        await writeRealRunTranscript(mRawRun, mRawEndedAt, [rawText]);
        const mRawStorePath = resolveSessionStorePathCore(undefined, {
          agentId: mRawRun.childAgentId,
        });
        const mRawSessionId = (await loadSessionEntryByKey(mRawRun.childSessionKey))!.sessionId;
        const mRawManager = await SessionManager.openAsync({
          agentId: mRawRun.childAgentId,
          sessionKey: mRawRun.childSessionKey,
          sessionId: mRawSessionId,
          storePath: mRawStorePath,
        });
        await mRawManager.appendMessageAsync({
          ...makeAgentAssistantMessage({
            content: [{ type: "text", text: `Mirror display ${mirrorSpec.label}` }],
            stopReason: "stop",
            timestamp: mRawEndedAt + 1,
            ...(mirrorSpec.model ? { model: mirrorSpec.model } : {}),
          }),
          ...(mirrorSpec.mirror ? { openclawDeliveryMirror: mirrorSpec.mirror } : {}),
          __openclaw: { runId: mRawRun.runId, runTerminal: true },
        } as never);
        const mRawEntry = {
          ...getSubagentRunByRunId(mRawRun.runId)!,
          execution: {
            ...getSubagentRunByRunId(mRawRun.runId)!.execution,
            status: "terminal" as const,
            endedAt: mRawEndedAt,
            outcome: { status: "ok" as const },
          },
          completion: {
            required: true,
            resultText: "Done.",
            terminalReply: { disposition: "visible" as const, text: "Done." },
          },
        };
        subagentRuns.set(mRawRun.runId, mRawEntry);
        const mRawRead = await readSubagentRunAnnounceResult(mRawEntry, () => mRawEntry);
        expect(mRawRead.text, mirrorSpec.label).toBe(`Mirror display ${mirrorSpec.label}`);
        expect(mRawRead.continuationParts, mirrorSpec.label).toEqual([rawText]);
      }

      // Unanimous Option (a): serialized write-admission refusal on ALL 6 writer paths for
      // post-cleanup raw delegate brackets, while ordinary plain writes & pre-cleanup brackets succeed.
      const completedRun = await spawnRun();
      const completedEndedAt = await markRunEnd();
      await writeRealRunTranscript(completedRun, completedEndedAt, ["Plain completed reply."]);
      await closeOpenClawStateDatabaseAsync();
      const completedDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const completedRow = completedDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(completedRun.runId) as { payload_json: string } | undefined;
      const completedParsed = JSON.parse(completedRow!.payload_json) as Record<string, unknown>;
      completedParsed.execution = {
        ...(completedParsed.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: completedEndedAt,
        outcome: { status: "ok" },
      };
      completedParsed.cleanupHandled = true;
      completedParsed.cleanupCompletedAt = completedEndedAt + 1;
      completedDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(completedParsed), completedRun.runId);
      completedDb.close();

      const cStorePath = resolveSessionStorePathCore(undefined, {
        agentId: completedRun.childAgentId,
      });
      const cSessionId = (await loadSessionEntryByKey(completedRun.childSessionKey))!.sessionId;
      const lateBracketMsg = (label: string, offset: number) =>
        ({
          ...makeAgentAssistantMessage({
            content: [{ type: "text", text: `Late [[CONTINUE_DELEGATE: QR-LATE-${label}]]` }],
            stopReason: "stop",
            timestamp: completedEndedAt + offset,
          }),
          __openclaw: { runId: completedRun.runId, runTerminal: true },
        }) as never;

      // Path 1: async SessionManager.appendMessageAsync -> refused before commit.
      const asyncMgr = await SessionManager.openAsync({
        agentId: completedRun.childAgentId,
        sessionKey: completedRun.childSessionKey,
        sessionId: cSessionId,
        storePath: cStorePath,
      });
      await expect(asyncMgr.appendMessageAsync(lateBracketMsg("ASYNC", 10))).rejects.toThrow(
        /completed subagent run/,
      );

      // Path 2: sync SessionManager.open().appendMessage -> refused before commit.
      const syncMgr = SessionManager.open({
        agentId: completedRun.childAgentId,
        sessionKey: completedRun.childSessionKey,
        sessionId: cSessionId,
        storePath: cStorePath,
      });
      expect(() => syncMgr.appendMessage(lateBracketMsg("SYNC", 11))).toThrow(
        /completed subagent run/,
      );

      // Path 3: sync SessionManager.open().appendMessageWithTranscriptAnchor -> refused before commit.
      expect(() =>
        syncMgr.appendMessageWithTranscriptAnchor(lateBracketMsg("SYNC-ANCHOR", 12)),
      ).toThrow(/completed subagent run/);

      // Path 4: worker appendTranscriptMessageSnapshotSync -> refused before commit.
      expect(() =>
        appendTranscriptMessageSnapshotSync(
          {
            agentId: completedRun.childAgentId,
            sessionKey: completedRun.childSessionKey,
            sessionId: cSessionId,
            storePath: cStorePath,
          },
          { message: lateBracketMsg("WORKER", 13) },
        ),
      ).toThrow(/completed subagent run/);

      // Path 5: Doctor import (appendTranscriptEventsInTransaction) -> refused before commit.
      const { openOpenClawAgentDatabase } = await import("../state/openclaw-agent-db.js");
      const agentDb = openOpenClawAgentDatabase({
        agentId: completedRun.childAgentId,
      });
      expect(() =>
        appendTranscriptEventsInTransaction(
          agentDb,
          {
            agentId: completedRun.childAgentId,
            sessionKey: completedRun.childSessionKey,
            sessionId: cSessionId,
          },
          [
            {
              type: "message",
              id: `doctor-import-${Date.now()}`,
              parentId: null,
              timestamp: new Date(completedEndedAt + 14).toISOString(),
              message: lateBracketMsg("DOCTOR", 14),
            } as never,
          ],
        ),
      ).toThrow(/completed subagent run/);

      // Narrow ordinary-write control (Elliott): plain bracket-free write to completed run SUCCEEDS.
      await expect(
        asyncMgr.appendMessageAsync({
          ...makeAgentAssistantMessage({
            content: [{ type: "text", text: "Ordinary post-cleanup note." }],
            stopReason: "stop",
            timestamp: completedEndedAt + 15,
          }),
          __openclaw: { runId: completedRun.runId, runTerminal: true },
        } as never),
      ).resolves.toBeTypeOf("string");

      // Path 6 (Queued write racing cleanup — both orderings):
      // Ordering A: cleanup commits while write is queued -> admitted write sees cleanupCompletedAt and refuses.
      const raceRun = await spawnRun();
      const raceEndedAt = await markRunEnd();
      await writeRealRunTranscript(raceRun, raceEndedAt, ["Initial."]);
      const raceStorePath = resolveSessionStorePathCore(undefined, {
        agentId: raceRun.childAgentId,
      });
      const raceSessionId = (await loadSessionEntryByKey(raceRun.childSessionKey))!.sessionId;
      const raceMgr = await SessionManager.openAsync({
        agentId: raceRun.childAgentId,
        sessionKey: raceRun.childSessionKey,
        sessionId: raceSessionId,
        storePath: raceStorePath,
      });
      // Queue an ordinary write first, then immediately queue the bracket write behind it while
      // cleanup commits via mutateSubagentRuns -> the queued bracket write enters serialized
      // admission AFTER cleanupCompletedAt is committed and is REFUSED before committing.
      const firstWrite = raceMgr.appendMessageAsync({
        ...makeAgentAssistantMessage({
          content: [{ type: "text", text: "Queued ordinary write." }],
          stopReason: "stop",
          timestamp: raceEndedAt + 1,
        }),
        __openclaw: { runId: raceRun.runId },
      } as never);
      const { mutateSubagentRuns } =
        await import("./subagents/registry/subagent-registry-persistence.js");
      await mutateSubagentRuns([raceRun.runId], (rows) => {
        const current = rows.get(raceRun.runId);
        if (!current) {
          return { value: undefined };
        }
        const next = {
          ...current,
          cleanupHandled: true,
          cleanupCompletedAt: raceEndedAt + 2,
        };
        return { value: next, postimages: new Map([[next.runId, next]]) };
      });
      await firstWrite;
      await expect(
        raceMgr.appendMessageAsync({
          ...makeAgentAssistantMessage({
            content: [{ type: "text", text: "[[CONTINUE_DELEGATE: QR-RACE-AFTER-CLEANUP]]" }],
            stopReason: "stop",
            timestamp: raceEndedAt + 3,
          }),
          __openclaw: { runId: raceRun.runId, runTerminal: true },
        } as never),
      ).rejects.toThrow(/completed subagent run/);

      // Core Fix (3): 7-day custody prune does NOT cause re-election of an already-resolved bracket.
      const prunedRun = await spawnRun();
      const prunedTask = "QR-POST-7DAY-PRUNE-NO-REELECT";
      const prunedEndedAt = await markRunEnd();
      await endRun(prunedRun, prunedEndedAt, `Done. [[CONTINUE_DELEGATE: ${prunedTask}]]`);
      await waitFor(
        async () => (await readCustodyRecordForTest(prunedRun.bracketRecordId)) !== undefined,
        10_000,
      );
      await settle(200);
      expect(getSubagentRunByRunId(prunedRun.runId)?.continuationBracketResolvedAt).toBeTypeOf(
        "number",
      );
      // Mark the custody record terminal and run 10-day prune so continuation_records deletes it.
      await closeOpenClawStateDatabaseAsync();
      const pruneDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      pruneDb
        .prepare(
          "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, terminal_notice_pending = NULL WHERE record_id = ?",
        )
        .run(prunedEndedAt + 1, prunedRun.bracketRecordId);
      pruneDb.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();
      await maintainContinuationCustody({
        aliveSince: prunedEndedAt,
        now: prunedEndedAt + 10 * DAY_MS,
      });
      expect(await readCustodyRecordForTest(prunedRun.bracketRecordId)).toBeUndefined();
      // Tombstone survives the 7-day prune: startup disposition scan must NOT reopen it.
      const scannedAfterPrune = await scanCompletedRunsForPersistedLateBrackets(
        rootRequester.sessionKey,
        rootRequester.agentId,
      );
      expect(scannedAfterPrune.some((candidate) => candidate.runId === prunedRun.runId)).toBe(
        false,
      );
      expect(await readCustodyRecordForTest(prunedRun.bracketRecordId)).toBeUndefined();
    },
  );

  it(
    "refuses parentCompletion late brackets (allows commentary), backfills legacy tombstone atomically before prune, and holds past-retention legacy ambiguous brackets",
    { timeout: 45_000 },
    async () => {
      // Round 25 (1): parentCompletion canonical row refuses late bracket append, while
      // commentary-only (phase: "commentary") messages are NOT falsely refused.
      const parentCompRun = await spawnRun();
      const parentCompEndedAt = await markRunEnd();
      await writeRealRunTranscript(parentCompRun, parentCompEndedAt, ["Parent reply."]);
      await closeOpenClawStateDatabaseAsync();
      const pcDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const pcRow = pcDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(parentCompRun.runId) as { payload_json: string } | undefined;
      const pcParsed = JSON.parse(pcRow!.payload_json) as Record<string, unknown>;
      const pcWrapped = {
        parentCompletion: {
          ...pcParsed,
          completionTarget: "parent",
          cleanupHandled: true,
          cleanupCompletedAt: parentCompEndedAt + 1,
        },
      };
      pcDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(pcWrapped), parentCompRun.runId);
      pcDb.close();
      const pcStorePath = resolveSessionStorePathCore(undefined, {
        agentId: parentCompRun.childAgentId,
      });
      const pcSessionId = (await loadSessionEntryByKey(parentCompRun.childSessionKey))!.sessionId;
      const pcMgr = await SessionManager.openAsync({
        agentId: parentCompRun.childAgentId,
        sessionKey: parentCompRun.childSessionKey,
        sessionId: pcSessionId,
        storePath: pcStorePath,
      });
      await expect(
        pcMgr.appendMessageAsync({
          ...makeAgentAssistantMessage({
            content: [{ type: "text", text: "[[CONTINUE_DELEGATE: QR-PARENT-COMP-REFUSED]]" }],
            stopReason: "stop",
            timestamp: parentCompEndedAt + 5,
          }),
          __openclaw: { runId: parentCompRun.runId, runTerminal: true },
        } as never),
      ).rejects.toThrow(/completed subagent run/);
      // Commentary-only intermediate message is NOT a final answer -> still accepted.
      await expect(
        pcMgr.appendMessageAsync({
          ...makeAgentAssistantMessage({
            content: [{ type: "text", text: "Thinking [[CONTINUE_DELEGATE: QR-COMMENTARY]]" }],
            stopReason: "stop",
            timestamp: parentCompEndedAt + 6,
          }),
          phase: "commentary",
          __openclaw: { runId: parentCompRun.runId },
        } as never),
      ).resolves.toBeTypeOf("string");

      // Round 25 (3a): Legacy already-resolved run WITHOUT continuationBracketResolvedAt ->
      // 10-day prune backfills continuationBracketResolvedAt from the retained custody row
      // in the same state.db transaction -> scan does NOT reopen or re-elect.
      const legacyResolvedRun = await spawnRun();
      const legacyResolvedEndedAt = await markRunEnd();
      await endRun(
        legacyResolvedRun,
        legacyResolvedEndedAt,
        "Done. [[CONTINUE_DELEGATE: QR-LEGACY-RESOLVED-BACKFILL]]",
      );
      await waitFor(
        async () =>
          (await readCustodyRecordForTest(legacyResolvedRun.bracketRecordId)) !== undefined,
        10_000,
      );
      await settle(200);
      await closeOpenClawStateDatabaseAsync();
      const lrDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const lrRow = lrDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(legacyResolvedRun.runId) as { payload_json: string } | undefined;
      const lrParsed = JSON.parse(lrRow!.payload_json) as Record<string, unknown>;
      delete lrParsed.continuationBracketResolvedAt;
      lrParsed.cleanupHandled = true;
      lrParsed.cleanupCompletedAt = legacyResolvedEndedAt + 1;
      lrDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(lrParsed), legacyResolvedRun.runId);
      lrDb
        .prepare(
          "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, terminal_notice_pending = NULL WHERE record_id = ?",
        )
        .run(legacyResolvedEndedAt + 1, legacyResolvedRun.bracketRecordId);
      lrDb.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();
      await maintainContinuationCustody({
        aliveSince: legacyResolvedEndedAt,
        now: legacyResolvedEndedAt + 10 * DAY_MS,
      });
      expect(await readCustodyRecordForTest(legacyResolvedRun.bracketRecordId)).toBeUndefined();
      await resetSubagentRegistryForTests({ persist: false });
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(legacyResolvedRun.runId) !== undefined, 5_000);
      expect(getSubagentRunByRunId(legacyResolvedRun.runId)?.continuationBracketResolvedAt).toBe(
        legacyResolvedEndedAt + 1,
      );
      const scannedLegacyResolved = await scanCompletedRunsForPersistedLateBrackets(
        rootRequester.sessionKey,
        rootRequester.agentId,
        legacyResolvedEndedAt + 10 * DAY_MS,
      );
      expect(
        scannedLegacyResolved.some((candidate) => candidate.runId === legacyResolvedRun.runId),
      ).toBe(false);

      // Round 25 (3b): Legacy ambiguous-history run (cleanupCompletedAt > 7d old, no tombstone,
      // no custody row) -> resolution is unknowable -> preserved in HOLD (never re-elected).
      const legacyAmbigRun = await spawnRun();
      const legacyAmbigEndedAt = await markRunEnd();
      await writeRealRunTranscript(legacyAmbigRun, legacyAmbigEndedAt, [
        "Done. [[CONTINUE_DELEGATE: QR-LEGACY-AMBIGUOUS-HOLD]]",
      ]);
      await closeOpenClawStateDatabaseAsync();
      const laDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const laRow = laDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(legacyAmbigRun.runId) as { payload_json: string } | undefined;
      const laParsed = JSON.parse(laRow!.payload_json) as Record<string, unknown>;
      laParsed.execution = {
        ...(laParsed.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: legacyAmbigEndedAt,
        outcome: { status: "ok" },
      };
      laParsed.cleanupHandled = true;
      laParsed.cleanupCompletedAt = legacyAmbigEndedAt;
      delete laParsed.continuationBracketResolvedAt;
      delete laParsed.continuationElectionPending;
      laDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(laParsed), legacyAmbigRun.runId);
      laDb.close();
      await resetSubagentRegistryForTests({ persist: false });
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(legacyAmbigRun.runId) !== undefined, 5_000);
      const scannedAmbig = await scanCompletedRunsForPersistedLateBrackets(
        rootRequester.sessionKey,
        rootRequester.agentId,
        legacyAmbigEndedAt + 10 * DAY_MS,
      );
      expect(scannedAmbig.some((candidate) => candidate.runId === legacyAmbigRun.runId)).toBe(
        false,
      );
      expect(await readCustodyRecordForTest(legacyAmbigRun.bracketRecordId)).toMatchObject({
        kind: "delegate",
        status: "failed",
        endedAt: Number.MAX_SAFE_INTEGER,
      });
      expect(dispatchesOf("QR-LEGACY-AMBIGUOUS-HOLD")).toBe(0);

      // Round 25 (3c): Unresolved legacy run within 7d retention (no tombstone, no custody row,
      // genuine raw bracket present) -> reopened with continuationElectionPending=true.
      const legacyUnresolvedRun = await spawnRun();
      const legacyUnresolvedEndedAt = await markRunEnd();
      await writeRealRunTranscript(legacyUnresolvedRun, legacyUnresolvedEndedAt, [
        "Done. [[CONTINUE_DELEGATE: QR-LEGACY-UNRESOLVED-REOPEN]]",
      ]);
      await closeOpenClawStateDatabaseAsync();
      const luDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const luRow = luDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(legacyUnresolvedRun.runId) as { payload_json: string } | undefined;
      const luParsed = JSON.parse(luRow!.payload_json) as Record<string, unknown>;
      luParsed.execution = {
        ...(luParsed.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: legacyUnresolvedEndedAt,
        outcome: { status: "ok" },
      };
      luParsed.cleanupHandled = true;
      luParsed.cleanupCompletedAt = legacyUnresolvedEndedAt;
      delete luParsed.continuationBracketResolvedAt;
      delete luParsed.continuationElectionPending;
      luDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(luParsed), legacyUnresolvedRun.runId);
      luDb.close();
      await resetSubagentRegistryForTests({ persist: false });
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(legacyUnresolvedRun.runId) !== undefined, 5_000);
      const scannedUnresolved = await scanCompletedRunsForPersistedLateBrackets(
        rootRequester.sessionKey,
        rootRequester.agentId,
        legacyUnresolvedEndedAt + DAY_MS,
      );
      expect(
        scannedUnresolved.some((candidate) => candidate.runId === legacyUnresolvedRun.runId),
      ).toBe(true);
      expect(getSubagentRunByRunId(legacyUnresolvedRun.runId)?.continuationElectionPending).toBe(
        true,
      );
    },
  );

  it(
    "selects earliest eligible raw bracket across hot and archive reads, and preserves legacy ambiguous HOLD across prune, restart, repeat scans, and unreadable archives",
    { timeout: 45_000 },
    async () => {
      const { createHash } = await import("node:crypto");
      const { listHeldBracketElections, reconcileBracketElection } =
        await import("../auto-reply/continuation/bracket-election-quarantine.js");
      const { openOpenClawAgentDatabase } = await import("../state/openclaw-agent-db.js");

      const asTerminalOk = (runId: string, endedAt: number) => {
        const row = getSubagentRunByRunId(runId)!;
        return {
          ...row,
          execution: {
            ...row.execution,
            status: "terminal" as const,
            endedAt,
            outcome: { status: "ok" as const },
          },
          completion: {
            ...row.completion,
            required: row.expectsCompletionMessage === true,
            terminalReply: { disposition: "empty" as const },
          },
        };
      };

      // Round 26 (a1): Hot SQLite — two eligible raw brackets + trailing delivery-mirror -> earliest wins.
      const twoBracketsRun = await spawnRun();
      const twoBracketsEndedAt = await markRunEnd();
      await writeRealRunTranscript(twoBracketsRun, twoBracketsEndedAt - 20, [
        "First [[CONTINUE_DELEGATE: QR-EARLIEST-1]]",
      ]);
      await writeRealRunTranscript(twoBracketsRun, twoBracketsEndedAt - 10, [
        "Second [[CONTINUE_DELEGATE: QR-LATER-2]]",
      ]);
      const tbStorePath = resolveSessionStorePathCore(undefined, {
        agentId: twoBracketsRun.childAgentId,
      });
      const tbSessionId =
        (await loadSessionEntryByKey(twoBracketsRun.childSessionKey))?.sessionId ??
        `session-${twoBracketsRun.runId}`;
      const tbMgr = await SessionManager.openAsync({
        agentId: twoBracketsRun.childAgentId,
        sessionKey: twoBracketsRun.childSessionKey,
        sessionId: tbSessionId,
        storePath: tbStorePath,
      });
      await tbMgr.appendMessageAsync({
        role: "assistant",
        content: [{ type: "text", text: "Mirror display only" }],
        api: "messages",
        provider: "openclaw",
        model: "delivery-mirror",
        stopReason: "stop",
        timestamp: twoBracketsEndedAt,
        __openclaw: { runId: twoBracketsRun.runId, runTerminal: true },
      } as never);
      const hotTwoRow = asTerminalOk(twoBracketsRun.runId, twoBracketsEndedAt);
      const hotTwoRead = await readSubagentRunAnnounceResult(hotTwoRow, () => hotTwoRow);
      expect(hotTwoRead.continuationParts?.join("\n")).toContain("QR-EARLIEST-1");
      expect(hotTwoRead.continuationParts?.join("\n")).not.toContain("QR-LATER-2");

      // Round 26 (a2): Hot SQLite — raw bracket followed by plain raw final -> earlier bracket wins.
      const bracketThenPlainRun = await spawnRun();
      const btpEndedAt = await markRunEnd();
      await writeRealRunTranscript(bracketThenPlainRun, btpEndedAt - 20, [
        "Earlier [[CONTINUE_DELEGATE: QR-BEFORE-PLAIN]]",
      ]);
      await writeRealRunTranscript(bracketThenPlainRun, btpEndedAt - 10, [
        "Later plain final answer",
      ]);
      const hotPlainRow = asTerminalOk(bracketThenPlainRun.runId, btpEndedAt);
      const hotPlainRead = await readSubagentRunAnnounceResult(hotPlainRow, () => hotPlainRow);
      expect(hotPlainRead.continuationParts?.join("\n")).toContain("QR-BEFORE-PLAIN");

      // Round 26 (a3): Registered archive — two eligible raw brackets + plain final + mirror -> earliest wins.
      const archiveRun = await spawnRun();
      const archiveEndedAt = await markRunEnd();
      const archiveStorePath = resolveSessionStorePathCore(undefined, {
        agentId: archiveRun.childAgentId,
      });
      const archiveSessionId = `session-${archiveRun.runId}`;
      await upsertSessionEntryCore(
        {
          agentId: archiveRun.childAgentId,
          sessionKey: archiveRun.childSessionKey,
          storePath: archiveStorePath,
        },
        { sessionId: archiveSessionId, updatedAt: archiveEndedAt },
      );
      const archiveLines = [
        JSON.stringify({
          type: "session",
          version: 3,
          id: archiveSessionId,
          timestamp: new Date(archiveEndedAt - 40).toISOString(),
        }),
        JSON.stringify({
          type: "message",
          id: "arch-1",
          timestamp: new Date(archiveEndedAt - 30).toISOString(),
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Arch first [[CONTINUE_DELEGATE: QR-ARCH-FIRST]]" }],
            api: "messages",
            provider: "anthropic",
            model: "claude-test",
            stopReason: "stop",
            timestamp: archiveEndedAt - 30,
            __openclaw: { runId: archiveRun.runId, runTerminal: true },
          },
        }),
        JSON.stringify({
          type: "message",
          id: "arch-2",
          timestamp: new Date(archiveEndedAt - 20).toISOString(),
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Arch second [[CONTINUE_DELEGATE: QR-ARCH-SECOND]]" }],
            api: "messages",
            provider: "anthropic",
            model: "claude-test",
            stopReason: "stop",
            timestamp: archiveEndedAt - 20,
            __openclaw: { runId: archiveRun.runId, runTerminal: true },
          },
        }),
        JSON.stringify({
          type: "message",
          id: "arch-3",
          timestamp: new Date(archiveEndedAt - 10).toISOString(),
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Arch plain final" }],
            api: "messages",
            provider: "anthropic",
            model: "claude-test",
            stopReason: "stop",
            timestamp: archiveEndedAt - 10,
            __openclaw: { runId: archiveRun.runId, runTerminal: true },
          },
        }),
        JSON.stringify({
          type: "message",
          id: "arch-4",
          timestamp: new Date(archiveEndedAt).toISOString(),
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Arch mirror" }],
            api: "messages",
            provider: "openclaw",
            model: "delivery-mirror",
            stopReason: "stop",
            timestamp: archiveEndedAt,
            __openclaw: { runId: archiveRun.runId, runTerminal: true },
          },
        }),
      ].join("\n");
      const archiveRecord = asTerminalOk(archiveRun.runId, archiveEndedAt);
      const archiveBlob = Buffer.from(archiveLines, "utf8");
      const archiveSha = createHash("sha256").update(archiveBlob).digest("hex");
      const agentDb = openOpenClawAgentDatabase({
        agentId: archiveRun.childAgentId,
      });
      agentDb.db
        .prepare(
          `INSERT INTO session_transcript_archives
            (session_id, generation, session_key, reason, encoding, archive_blob, archive_sha256, archive_name, created_at, published_at)
           VALUES (?, ?, ?, 'deleted', 'identity', ?, ?, ?, ?, ?)`,
        )
        .run(
          archiveSessionId,
          `gen-${archiveRun.runId}`,
          archiveRun.childSessionKey,
          archiveBlob,
          archiveSha,
          `${archiveSessionId}.deleted.jsonl`,
          archiveEndedAt,
          archiveEndedAt,
        );
      await closeOpenClawAgentDatabasesForTestAsync();
      const archiveRead = await readSubagentRunAnnounceResult(archiveRecord, () => archiveRecord);
      expect(archiveRead.continuationParts?.join("\n")).toContain("QR-ARCH-FIRST");
      expect(archiveRead.continuationParts?.join("\n")).not.toContain("QR-ARCH-SECOND");

      // Round 26 (b1): Legacy ambiguous-history HOLD persists across prune, restart, and a second scan;
      // listHeldBracketElections includes it; continuationBracketResolvedAt stays undefined; reconcileBracketElection works.
      const ambigRun = await spawnRun();
      const ambigEndedAt = await markRunEnd();
      await writeRealRunTranscript(ambigRun, ambigEndedAt, [
        "Done. [[CONTINUE_DELEGATE: QR-R26-AMBIG-HOLD]]",
      ]);
      await closeOpenClawStateDatabaseAsync();
      const r26Db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const r26Row = r26Db
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(ambigRun.runId) as { payload_json: string } | undefined;
      const r26Parsed = JSON.parse(r26Row!.payload_json) as Record<string, unknown>;
      r26Parsed.execution = {
        ...(r26Parsed.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: ambigEndedAt,
        outcome: { status: "ok" },
      };
      r26Parsed.cleanupHandled = true;
      r26Parsed.cleanupCompletedAt = ambigEndedAt;
      delete r26Parsed.continuationBracketResolvedAt;
      delete r26Parsed.continuationElectionPending;
      r26Db
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(r26Parsed), ambigRun.runId);
      r26Db.close();
      await resetSubagentRegistryForTests({ persist: false });
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(ambigRun.runId) !== undefined, 5_000);

      // First scan creates durable HOLD.
      await scanCompletedRunsForPersistedLateBrackets(
        rootRequester.sessionKey,
        rootRequester.agentId,
        ambigEndedAt + 10 * DAY_MS,
      );
      const heldAfterFirst = await listHeldBracketElections(rootRequester);
      expect(heldAfterFirst.some((r) => r.recordId === ambigRun.bracketRecordId)).toBe(true);
      expect(getSubagentRunByRunId(ambigRun.runId)?.continuationBracketResolvedAt).toBeUndefined();

      // Prune + full DB reopen + second scan: HOLD must survive and NOT backfill continuationBracketResolvedAt.
      await maintainContinuationCustody({
        aliveSince: ambigEndedAt,
        now: ambigEndedAt + 20 * DAY_MS,
      });
      await closeOpenClawStateDatabaseAsync();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();
      await resetSubagentRegistryForTests({ persist: false });
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(ambigRun.runId) !== undefined, 5_000);

      await scanCompletedRunsForPersistedLateBrackets(
        rootRequester.sessionKey,
        rootRequester.agentId,
        ambigEndedAt + 20 * DAY_MS,
      );
      expect(getSubagentRunByRunId(ambigRun.runId)?.continuationBracketResolvedAt).toBeUndefined();
      const heldAfterSecond = await listHeldBracketElections(rootRequester);
      expect(heldAfterSecond.some((r) => r.recordId === ambigRun.bracketRecordId)).toBe(true);
      expect(dispatchesOf("QR-R26-AMBIG-HOLD")).toBe(0);

      // Requester can reconcile the held legacy election cleanly.
      expect(
        await reconcileBracketElection({
          recordId: ambigRun.bracketRecordId,
          requester: rootRequester,
        }),
      ).toBe("reconciled");

      // Round 26 (b2): Past-retention legacy run with an unreadable transcript must NOT clear
      // cleanupCompletedAt or set continuationElectionPending; once readable, it creates a HOLD.
      const unavailOldRun = await spawnRun();
      const unavailOldEndedAt = await markRunEnd();
      await closeOpenClawStateDatabaseAsync();
      const uoDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const uoRow = uoDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(unavailOldRun.runId) as { payload_json: string } | undefined;
      const uoParsed = JSON.parse(uoRow!.payload_json) as Record<string, unknown>;
      uoParsed.execution = {
        ...(uoParsed.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: unavailOldEndedAt,
        outcome: { status: "ok" },
      };
      uoParsed.cleanupHandled = true;
      uoParsed.cleanupCompletedAt = unavailOldEndedAt;
      delete uoParsed.continuationBracketResolvedAt;
      delete uoParsed.continuationElectionPending;
      uoDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(uoParsed), unavailOldRun.runId);
      uoDb.close();
      await resetSubagentRegistryForTests({ persist: false });
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(unavailOldRun.runId) !== undefined, 5_000);

      // Transcript has no events yet -> authoritativeSourceUnavailable=true -> must keep cleanupCompletedAt & NOT set pending.
      const reopenedUnavail = await scanCompletedRunsForPersistedLateBrackets(
        rootRequester.sessionKey,
        rootRequester.agentId,
        unavailOldEndedAt + 10 * DAY_MS,
      );
      expect(reopenedUnavail.some((r) => r.runId === unavailOldRun.runId)).toBe(false);
      expect(getSubagentRunByRunId(unavailOldRun.runId)?.cleanupCompletedAt).toBe(
        unavailOldEndedAt,
      );
      expect(getSubagentRunByRunId(unavailOldRun.runId)?.continuationElectionPending).not.toBe(
        true,
      );
    },
  );

  it(
    "does not stamp mirror-only old runs, honors warm-registry SQLite backfill, lists/reconciles R25-format HOLDs, advances capped scan cursor past unavailable runs, and refuses in-memory late brackets",
    { timeout: 45_000 },
    async () => {
      const { createHash } = await import("node:crypto");
      const { listHeldBracketElections, reconcileBracketElection } =
        await import("../auto-reply/continuation/bracket-election-quarantine.js");
      const { openOpenClawAgentDatabase } = await import("../state/openclaw-agent-db.js");

      // Round 27 (1): Old run (>7d) with ONLY mirror display evidence must NOT stamp
      // continuationBracketResolvedAt; when genuine archive becomes readable, scan creates a HOLD.
      const mirrorOnlyRun = await spawnRun();
      const mirrorOnlyEndedAt = await markRunEnd();
      const moStorePath = resolveSessionStorePathCore(undefined, {
        agentId: mirrorOnlyRun.childAgentId,
      });
      const moSessionId = `session-${mirrorOnlyRun.runId}`;
      await upsertSessionEntryCore(
        {
          agentId: mirrorOnlyRun.childAgentId,
          sessionKey: mirrorOnlyRun.childSessionKey,
          storePath: moStorePath,
        },
        { sessionId: moSessionId, updatedAt: mirrorOnlyEndedAt },
      );
      const moMgr = await SessionManager.openAsync({
        agentId: mirrorOnlyRun.childAgentId,
        sessionKey: mirrorOnlyRun.childSessionKey,
        sessionId: moSessionId,
        storePath: moStorePath,
      });
      await moMgr.appendMessageAsync({
        role: "assistant",
        content: [{ type: "text", text: "Mirror only display" }],
        api: "messages",
        provider: "openclaw",
        model: "delivery-mirror",
        stopReason: "stop",
        timestamp: mirrorOnlyEndedAt,
        __openclaw: { runId: mirrorOnlyRun.runId, runTerminal: true },
      } as never);
      await closeOpenClawStateDatabaseAsync();
      const moDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const moRow = moDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(mirrorOnlyRun.runId) as { payload_json: string } | undefined;
      const moParsed = JSON.parse(moRow!.payload_json) as Record<string, unknown>;
      moParsed.execution = {
        ...(moParsed.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: mirrorOnlyEndedAt,
        outcome: { status: "ok" },
      };
      moParsed.cleanupHandled = true;
      moParsed.cleanupCompletedAt = mirrorOnlyEndedAt;
      delete moParsed.continuationBracketResolvedAt;
      delete moParsed.continuationElectionPending;
      moDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(moParsed), mirrorOnlyRun.runId);
      moDb.close();
      await resetSubagentRegistryForTests({ persist: false });
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(mirrorOnlyRun.runId) !== undefined, 5_000);

      await scanCompletedRunsForPersistedLateBrackets(
        rootRequester.sessionKey,
        rootRequester.agentId,
        mirrorOnlyEndedAt + 10 * DAY_MS,
      );
      expect(
        getSubagentRunByRunId(mirrorOnlyRun.runId)?.continuationBracketResolvedAt,
      ).toBeUndefined();
      expect(getSubagentRunByRunId(mirrorOnlyRun.runId)?.cleanupCompletedAt).toBe(
        mirrorOnlyEndedAt,
      );

      // Now genuine archive becomes readable -> scan creates canonical HOLD.
      const moArchiveLines = [
        JSON.stringify({
          type: "session",
          version: 3,
          id: moSessionId,
          timestamp: new Date(mirrorOnlyEndedAt - 20).toISOString(),
        }),
        JSON.stringify({
          type: "message",
          id: "mo-arch-1",
          timestamp: new Date(mirrorOnlyEndedAt - 10).toISOString(),
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Real raw [[CONTINUE_DELEGATE: QR-R27-MIRROR-HOLD]]" }],
            api: "messages",
            provider: "anthropic",
            model: "claude-test",
            stopReason: "stop",
            timestamp: mirrorOnlyEndedAt - 10,
            __openclaw: { runId: mirrorOnlyRun.runId, runTerminal: true },
          },
        }),
      ].join("\n");
      const moBlob = Buffer.from(moArchiveLines, "utf8");
      const moAgentDb = openOpenClawAgentDatabase({
        agentId: mirrorOnlyRun.childAgentId,
      });
      moAgentDb.db
        .prepare(
          `INSERT INTO session_transcript_archives
            (session_id, generation, session_key, reason, encoding, archive_blob, archive_sha256, archive_name, created_at, published_at)
           VALUES (?, ?, ?, 'deleted', 'identity', ?, ?, ?, ?, ?)`,
        )
        .run(
          moSessionId,
          `gen-${mirrorOnlyRun.runId}`,
          mirrorOnlyRun.childSessionKey,
          moBlob,
          createHash("sha256").update(moBlob).digest("hex"),
          `${moSessionId}.deleted.jsonl`,
          mirrorOnlyEndedAt,
          mirrorOnlyEndedAt,
        );
      await closeOpenClawAgentDatabasesForTestAsync();

      await scanCompletedRunsForPersistedLateBrackets(
        rootRequester.sessionKey,
        rootRequester.agentId,
        mirrorOnlyEndedAt + 10 * DAY_MS,
      );
      const heldMirror = await listHeldBracketElections(rootRequester);
      expect(heldMirror.some((r) => r.recordId === mirrorOnlyRun.bracketRecordId)).toBe(true);
      expect(dispatchesOf("QR-R27-MIRROR-HOLD")).toBe(0);

      // Round 27 (2): Warm-registry backfill — SQLite backfills continuationBracketResolvedAt
      // while subagentRuns stays warm -> scan reads durable SQLite row and creates NO HOLD.
      const warmRun = await spawnRun();
      const warmEndedAt = await markRunEnd();
      await writeRealRunTranscript(warmRun, warmEndedAt, [
        "Done. [[CONTINUE_DELEGATE: QR-R27-WARM-RESOLVED]]",
      ]);
      await endRun(warmRun, warmEndedAt, "Done. [[CONTINUE_DELEGATE: QR-R27-WARM-RESOLVED]]");
      await waitFor(
        async () => (await readCustodyRecordForTest(warmRun.bracketRecordId)) !== undefined,
        10_000,
      );
      await settle(200);
      await closeOpenClawStateDatabaseAsync();
      const warmDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const warmRow = warmDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(warmRun.runId) as { payload_json: string } | undefined;
      const warmParsed = JSON.parse(warmRow!.payload_json) as Record<string, unknown>;
      delete warmParsed.continuationBracketResolvedAt;
      warmParsed.cleanupHandled = true;
      warmParsed.cleanupCompletedAt = warmEndedAt;
      warmDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(warmParsed), warmRun.runId);
      warmDb
        .prepare(
          "UPDATE continuation_records SET status = 'cancelled', ended_at = ?, terminal_notice_pending = NULL WHERE record_id = ?",
        )
        .run(warmEndedAt + 5, warmRun.bracketRecordId);
      warmDb.close();
      await resetSubagentRegistryForTests({ persist: false });
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(warmRun.runId) !== undefined, 5_000);
      // Registry is now WARM without continuationBracketResolvedAt. Prune backfills SQLite ONLY.
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();
      await maintainContinuationCustody({
        aliveSince: warmEndedAt,
        now: warmEndedAt + 10 * DAY_MS,
      });
      // Do NOT reset the registry — scan while warm!
      await scanCompletedRunsForPersistedLateBrackets(
        rootRequester.sessionKey,
        rootRequester.agentId,
        warmEndedAt + 10 * DAY_MS,
      );
      expect(getSubagentRunByRunId(warmRun.runId)?.continuationBracketResolvedAt).toBe(
        warmEndedAt + 5,
      );
      expect(
        (await listHeldBracketElections(rootRequester)).some(
          (r) => r.recordId === warmRun.bracketRecordId,
        ),
      ).toBe(false);

      // Round 27 (3): Prior R25-format HOLD row is listed and reconcilable.
      const r25HoldRun = await spawnRun();
      const r25EndedAt = await markRunEnd();
      await closeOpenClawStateDatabaseAsync();
      const r25Db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      r25Db
        .prepare(
          `INSERT INTO continuation_records
            (record_id, kind, owner_session_key, status, phase, failure_reason, state_json, revision, created_at, updated_at, ended_at, terminal_notice_pending)
           VALUES (?, 'delegate', ?, 'failed', ?, ?, ?, 1, ?, ?, ?, NULL)`,
        )
        .run(
          r25HoldRun.bracketRecordId,
          r25HoldRun.childSessionKey,
          "Bracket election held: legacy completed run past custody retention",
          "Legacy completed run predates custody retention without a resolution tombstone; held without re-election.",
          JSON.stringify({
            task: "QR-R27-LEGACY-R25-HOLD",
            originRunId: r25HoldRun.runId,
            quarantined: true,
          }),
          r25EndedAt,
          r25EndedAt,
          Number.MAX_SAFE_INTEGER,
        );
      r25Db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();
      expect(
        (await listHeldBracketElections(rootRequester)).some(
          (r) => r.recordId === r25HoldRun.bracketRecordId,
        ),
      ).toBe(true);
      expect(
        await reconcileBracketElection({
          recordId: r25HoldRun.bracketRecordId,
          requester: rootRequester,
        }),
      ).toBe("reconciled");

      // Round 27 (4): Capped backlog cursor advances past unavailable runs to reach later readable run.
      const capUnavail1 = await spawnRun();
      const capUnavail2 = await spawnRun();
      const capReadable = await spawnRun();
      const capEndedAt = await markRunEnd();
      await writeRealRunTranscript(capReadable, capEndedAt, [
        "Done. [[CONTINUE_DELEGATE: QR-R27-CAPPED-REACHED]]",
      ]);
      await closeOpenClawStateDatabaseAsync();
      const capDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      for (const r of [capUnavail1, capUnavail2, capReadable]) {
        const row = capDb
          .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
          .get(r.runId) as { payload_json: string } | undefined;
        const parsed = JSON.parse(row!.payload_json) as Record<string, unknown>;
        parsed.execution = {
          ...(parsed.execution as Record<string, unknown>),
          status: "terminal",
          endedAt: capEndedAt,
          outcome: { status: "ok" },
        };
        parsed.cleanupHandled = true;
        parsed.cleanupCompletedAt = capEndedAt;
        delete parsed.continuationBracketResolvedAt;
        delete parsed.continuationElectionPending;
        capDb
          .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
          .run(JSON.stringify(parsed), r.runId);
      }
      capDb.close();
      await resetSubagentRegistryForTests({ persist: false });
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(capReadable.runId) !== undefined, 5_000);
      // With maxRuns=1, scanning repeatedly advances the cursor until capReadable is reopened.
      let reachedCapReadable = false;
      for (let pass = 0; pass < 6 && !reachedCapReadable; pass += 1) {
        const reopened = await scanCompletedRunsForPersistedLateBrackets(
          rootRequester.sessionKey,
          rootRequester.agentId,
          capEndedAt + DAY_MS,
          1,
        );
        if (reopened.some((r) => r.runId === capReadable.runId)) {
          reachedCapReadable = true;
        }
      }
      expect(reachedCapReadable).toBe(true);

      // Round 27 (5): In-memory SessionManager refuses post-cleanup raw delegate bracket while
      // still allowing ordinary plain writes to that completed run.
      const inMemMgr = SessionManager.inMemory();
      expect(() =>
        inMemMgr.appendMessage({
          role: "assistant",
          content: [{ type: "text", text: "Late [[CONTINUE_DELEGATE: QR-R27-INMEM-REFUSED]]" }],
          api: "messages",
          provider: "anthropic",
          model: "claude-test",
          stopReason: "stop",
          timestamp: capEndedAt + 10,
          __openclaw: { runId: warmRun.runId, runTerminal: true },
        } as never),
      ).toThrow(/Cannot append continuation delegate bracket to completed subagent run/);
      expect(
        inMemMgr.appendMessage({
          role: "assistant",
          content: [{ type: "text", text: "Ordinary plain message to completed run" }],
          api: "messages",
          provider: "anthropic",
          model: "claude-test",
          stopReason: "stop",
          timestamp: capEndedAt + 20,
          __openclaw: { runId: warmRun.runId, runTerminal: true },
        } as never),
      ).toBeTruthy();
    },
  );

  it(
    "advances mixed-case scan cursor across fresh restarts and holds state.db IMMEDIATE fence during batched Doctor flushRows",
    { timeout: 45_000 },
    async () => {
      const { listHeldBracketElections } =
        await import("../auto-reply/continuation/bracket-election-quarantine.js");
      const { openOpenClawAgentDatabase } = await import("../state/openclaw-agent-db.js");
      const { resolveSqliteTranscriptScope } =
        await import("../config/sessions/session-accessor.sqlite-scope.js");

      // Round 28 (4): Consistent codepoint ordering + durable restart-safe cursor across fresh
      // registry reopen with mixed-case IDs (unavailable a000... vs readable B000...).
      const mcUnavail1 = await spawnRun();
      const mcUnavail2 = await spawnRun();
      const mcReadable = await spawnRun();
      const mcEndedAt = await markRunEnd();
      const mcRemap: Array<[typeof mcUnavail1, string]> = [
        [mcUnavail1, `a000-r28-unavail-1-${mcUnavail1.runId}`],
        [mcUnavail2, `a000-r28-unavail-2-${mcUnavail2.runId}`],
        [mcReadable, `B000-r28-readable-3-${mcReadable.runId}`],
      ];
      const mcReadableNewId = mcRemap[2]![1];
      // Write the raw transcript BEFORE marking cleanupCompletedAt (pre-cleanup bracket).
      await writeRealRunTranscript({ ...mcReadable, runId: mcReadableNewId }, mcEndedAt, [
        "Done. [[CONTINUE_DELEGATE: QR-R28-MIXED-CASE-CURSOR]]",
      ]);
      await closeOpenClawStateDatabaseAsync();
      const mcDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      for (const [r, newId] of mcRemap) {
        const row = mcDb
          .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
          .get(r.runId) as { payload_json: string } | undefined;
        const parsed = JSON.parse(row!.payload_json) as Record<string, unknown>;
        parsed.runId = newId;
        parsed.execution = {
          ...(parsed.execution as Record<string, unknown>),
          status: "terminal",
          endedAt: mcEndedAt,
          outcome: { status: "ok" },
        };
        parsed.cleanupHandled = true;
        parsed.cleanupCompletedAt = mcEndedAt;
        delete parsed.continuationBracketResolvedAt;
        delete parsed.continuationElectionPending;
        delete parsed.continuationLateBracketScanAt;
        mcDb
          .prepare("UPDATE subagent_runs SET run_id = ?, payload_json = ? WHERE run_id = ?")
          .run(newId, JSON.stringify(parsed), r.runId);
      }
      mcDb.close();
      // Run capped scans (maxRuns=1) with a FULL registry + DB reopen between each pass.
      let heldMixedCase = false;
      for (let pass = 0; pass < 4 && !heldMixedCase; pass += 1) {
        await closeOpenClawStateDatabaseAsync();
        await resetSubagentRegistryForTests({ persist: false });
        await initSubagentRegistry();
        await waitFor(() => getSubagentRunByRunId(mcReadableNewId) !== undefined, 5_000);
        await scanCompletedRunsForPersistedLateBrackets(
          rootRequester.sessionKey,
          rootRequester.agentId,
          mcEndedAt + 10 * DAY_MS + pass,
          1,
        );
        const held = await listHeldBracketElections(rootRequester);
        if (
          held.some(
            (rec) =>
              rec.recordId ===
              continuationBracketDelegateRecordId(mcReadable.childSessionKey, mcReadableNewId),
          )
        ) {
          heldMixedCase = true;
        }
      }
      expect(heldMixedCase).toBe(true);

      // Round 28 (5): Batched Doctor import (appendTranscriptEventsInTransaction) holds state.db's
      // IMMEDIATE write lock during flushRows INSERT, blocking any competing cleanup commit.
      const batchRun = await spawnRun();
      const batchEndedAt = await markRunEnd();
      const batchStorePath = resolveSessionStorePathCore(undefined, {
        agentId: batchRun.childAgentId,
      });
      const batchSessionId = `session-${batchRun.runId}`;
      await upsertSessionEntryCore(
        {
          agentId: batchRun.childAgentId,
          sessionKey: batchRun.childSessionKey,
          storePath: batchStorePath,
        },
        { sessionId: batchSessionId, updatedAt: batchEndedAt },
      );
      const batchScope = resolveSqliteTranscriptScope({
        agentId: batchRun.childAgentId,
        sessionKey: batchRun.childSessionKey,
        sessionId: batchSessionId,
        storePath: batchStorePath,
      });
      const sepStateDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const batchStateRow = sepStateDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(batchRun.runId) as { payload_json: string } | undefined;
      const batchStateParsed = JSON.parse(batchStateRow!.payload_json) as Record<string, unknown>;
      batchStateParsed.parentCompletion = {
        completionTarget: "parent",
        cleanupCompletedAt: batchEndedAt,
      };
      sepStateDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(batchStateParsed), batchRun.runId);
      sepStateDb.close();
      const batchAgentDb = openOpenClawAgentDatabase({
        agentId: batchRun.childAgentId,
      });
      expect(() =>
        appendTranscriptEventsInTransaction(batchAgentDb, batchScope, [
          {
            type: "message",
            id: "r28-batch-late-1",
            timestamp: new Date(batchEndedAt + 10).toISOString(),
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Late [[CONTINUE_DELEGATE: QR-R28-BATCH-REFUSED]]" }],
              api: "messages",
              provider: "anthropic",
              model: "claude-test",
              stopReason: "stop",
              timestamp: batchEndedAt + 10,
              __openclaw: { runId: batchRun.runId, runTerminal: true },
            },
          } as never,
        ]),
      ).toThrow(/Cannot append continuation delegate bracket to completed subagent run/);
      const persistedBatchRows = batchAgentDb.db
        .prepare("SELECT count(*) AS cnt FROM transcript_events WHERE session_id = ?")
        .get(batchSessionId) as { cnt: number };
      expect(persistedBatchRows.cnt).toBe(0);
      await closeOpenClawAgentDatabasesForTestAsync();
    },
  );

  it(
    "refuses two-session outer agent-DB COMMIT when cleanup commits between session 1 flush and COMMIT, retains custody across death-between-commits + restart, and keeps cleanup incomplete when post-commit sweep fails",
    { timeout: 45_000 },
    async () => {
      const { openOpenClawAgentDatabase, runOpenClawAgentWriteTransaction } =
        await import("../state/openclaw-agent-db.js");
      const { resolveSqliteTranscriptScope } =
        await import("../config/sessions/session-accessor.sqlite-scope.js");

      // Round 29 (5a): Two-session outer agent-DB transaction (no commit hook):
      // Session 1 flushes a raw delegate bracket while run1 is NOT yet cleaned up;
      // before outer agent.db COMMIT (while session 2 writes), a second state.db connection
      // commits parentCompletion.cleanupCompletedAt for run1 -> outer withCommit fence MUST
      // refuse and roll back the entire agent.db transaction so 0 bracket rows survive reopen.
      const s1Run = await spawnRun();
      const s2Run = await spawnRun();
      const r29EndedAt = await markRunEnd();
      const r29StorePath = resolveSessionStorePathCore(undefined, {
        agentId: s1Run.childAgentId,
      });
      const s1SessionId = `session-${s1Run.runId}`;
      const s2SessionId = `session-${s2Run.runId}`;
      await upsertSessionEntryCore(
        {
          agentId: s1Run.childAgentId,
          sessionKey: s1Run.childSessionKey,
          storePath: r29StorePath,
        },
        { sessionId: s1SessionId, updatedAt: r29EndedAt },
      );
      await upsertSessionEntryCore(
        {
          agentId: s2Run.childAgentId,
          sessionKey: s2Run.childSessionKey,
          storePath: r29StorePath,
        },
        { sessionId: s2SessionId, updatedAt: r29EndedAt },
      );
      const s1Scope = resolveSqliteTranscriptScope({
        agentId: s1Run.childAgentId,
        sessionKey: s1Run.childSessionKey,
        sessionId: s1SessionId,
        storePath: r29StorePath,
      });
      const s2Scope = resolveSqliteTranscriptScope({
        agentId: s2Run.childAgentId,
        sessionKey: s2Run.childSessionKey,
        sessionId: s2SessionId,
        storePath: r29StorePath,
      });
      expect(() =>
        runOpenClawAgentWriteTransaction(
          (database) => {
            // Session 1: flushes bracket while run1 is still pre-cleanup.
            appendTranscriptEventsInTransaction(database, s1Scope, [
              {
                type: "message",
                id: "r29-two-session-s1",
                timestamp: new Date(r29EndedAt).toISOString(),
                message: {
                  role: "assistant",
                  content: [
                    { type: "text", text: "S1 [[CONTINUE_DELEGATE: QR-R29-BEFORE-COMMIT]]" },
                  ],
                  api: "messages",
                  provider: "anthropic",
                  model: "claude-test",
                  stopReason: "stop",
                  timestamp: r29EndedAt,
                  __openclaw: { runId: s1Run.runId, runTerminal: true },
                },
              } as never,
            ]);
            // Competing second state.db connection commits cleanup BEFORE outer agent COMMIT!
            const competingStateDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
            const row = competingStateDb
              .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
              .get(s1Run.runId) as { payload_json: string } | undefined;
            const parsed = JSON.parse(row!.payload_json) as Record<string, unknown>;
            parsed.cleanupHandled = true;
            parsed.cleanupCompletedAt = r29EndedAt + 1;
            competingStateDb
              .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
              .run(JSON.stringify(parsed), s1Run.runId);
            competingStateDb.close();
            // Session 2: ordinary write in the same outer agent.db transaction.
            appendTranscriptEventsInTransaction(database, s2Scope, [
              {
                type: "message",
                id: "r29-two-session-s2",
                timestamp: new Date(r29EndedAt + 2).toISOString(),
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "Ordinary session 2 message" }],
                  api: "messages",
                  provider: "anthropic",
                  model: "claude-test",
                  stopReason: "stop",
                  timestamp: r29EndedAt + 2,
                  __openclaw: { runId: s2Run.runId, runTerminal: true },
                },
              } as never,
            ]);
          },
          { agentId: s1Run.childAgentId },
        ),
      ).toThrow(/Cannot append continuation delegate bracket to completed subagent run/);
      // Reopen fresh and verify ZERO rows survived rollback.
      await closeOpenClawAgentDatabasesForTestAsync();
      const verifyAgentDb = openOpenClawAgentDatabase({
        agentId: s1Run.childAgentId,
      });
      const s1Count = verifyAgentDb.db
        .prepare("SELECT count(*) AS cnt FROM transcript_events WHERE session_id = ?")
        .get(s1SessionId) as { cnt: number };
      expect(s1Count.cnt).toBe(0);
      await closeOpenClawAgentDatabasesForTestAsync();

      // Round 29 (5b): Death between agent.db bracket commit and post-commit sweep + restart ->
      // restart scan retains custody and reopens continuationElectionPending=true.
      const deathRun = await spawnRun();
      const deathEndedAt = await markRunEnd();
      await writeRealRunTranscript(deathRun, deathEndedAt, [
        "Done. [[CONTINUE_DELEGATE: QR-R29-DEATH-BETWEEN-COMMITS]]",
      ]);
      await closeOpenClawStateDatabaseAsync();
      const dDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const dRow = dDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(deathRun.runId) as { payload_json: string } | undefined;
      const dParsed = JSON.parse(dRow!.payload_json) as Record<string, unknown>;
      dParsed.execution = {
        ...(dParsed.execution as Record<string, unknown>),
        status: "terminal",
        endedAt: deathEndedAt,
        outcome: { status: "ok" },
      };
      dParsed.cleanupHandled = true;
      dParsed.cleanupCompletedAt = deathEndedAt + 1;
      delete dParsed.continuationBracketResolvedAt;
      delete dParsed.continuationElectionPending;
      dDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(dParsed), deathRun.runId);
      dDb.close();
      await resetSubagentRegistryForTests({ persist: false });
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(deathRun.runId) !== undefined, 5_000);
      const reopenedAfterDeath = await scanCompletedRunsForPersistedLateBrackets(
        rootRequester.sessionKey,
        rootRequester.agentId,
        deathEndedAt + 1_000,
      );
      expect(reopenedAfterDeath.some((r) => r.runId === deathRun.runId)).toBe(true);
      expect(getSubagentRunByRunId(deathRun.runId)?.continuationElectionPending).toBe(true);
      expect(getSubagentRunByRunId(deathRun.runId)?.cleanupCompletedAt).toBeUndefined();

      // Round 29 (5c): Failed/unavailable sweep keeps cleanup incomplete (never silently complete).
      const failedSweepRun = await spawnRun();
      const failedSweepEndedAt = await markRunEnd();
      // Deliberately write NO transcript events so the real SQLite read sees authoritativeSourceUnavailable=true.
      emitAgentEvent({
        runId: failedSweepRun.runId,
        stream: "lifecycle",
        data: {
          phase: "end",
          startedAt: failedSweepRun.startedAt,
          endedAt: failedSweepEndedAt,
          terminalReply: {
            disposition: "visible",
            text: "Plain preview without readable transcript",
          },
        },
      });
      await waitFor(
        () => getSubagentRunByRunId(failedSweepRun.runId)?.continuationElectionPending === true,
        10_000,
      );
      expect(getSubagentRunByRunId(failedSweepRun.runId)?.cleanupCompletedAt).toBeUndefined();
    },
  );

  it(
    "preserves staged bracket IDs across nested savepoint release to outer COMMIT, refuses when subagent_runs is missing, and refuses against a stale BEGIN DEFERRED snapshot",
    { timeout: 45_000 },
    async () => {
      const { openOpenClawAgentDatabase, runOpenClawAgentWriteTransaction } =
        await import("../state/openclaw-agent-db.js");
      const { openOpenClawStateDatabase } = await import("../state/openclaw-state-db.js");
      const { withLateSubagentBracketRunIdsStateFence } =
        await import("../state/late-subagent-bracket-fence.js");
      const { appendTranscriptEventInTransaction } =
        await import("../config/sessions/session-accessor.sqlite-transcript-store.js");
      const { mutateSubagentRuns } =
        await import("./subagents/registry/subagent-registry-persistence.js");
      const { resolveSqliteTranscriptScope } =
        await import("../config/sessions/session-accessor.sqlite-scope.js");

      // Round 32 (2): Ordinary bracket-free final answer completes cleanly (no over-retention).
      const plainCompleteRun = await spawnRun();
      const plainCompleteEndedAt = await markRunEnd();
      await mutateSubagentRuns([plainCompleteRun.runId], (rows) => {
        const cur = rows.get(plainCompleteRun.runId);
        if (!cur) {
          return { value: undefined };
        }
        const next = { ...cur, suppressCompletionDelivery: true };
        return { value: next, postimages: new Map([[next.runId, next]]) };
      });
      await writeRealRunTranscript(plainCompleteRun, plainCompleteEndedAt, [
        "Ordinary bracket-free final answer.",
      ]);
      await endRun(plainCompleteRun, plainCompleteEndedAt, "Ordinary bracket-free final answer.");
      await waitFor(
        () =>
          typeof getSubagentRunByRunId(plainCompleteRun.runId)?.cleanupCompletedAt === "number" &&
          typeof getSubagentRunByRunId(plainCompleteRun.runId)?.continuationBracketResolvedAt ===
            "number",
        10_000,
      );
      expect(getSubagentRunByRunId(plainCompleteRun.runId)?.continuationElectionPending).not.toBe(
        true,
      );

      // Round 30 (1): Nested savepoint transaction (worker-turn commit pattern):
      // inner savepoint appends a raw delegate bracket and releases its savepoint;
      // competing cleanup commits before outer COMMIT -> outer COMMIT MUST refuse & roll back.
      const nestedRun = await spawnRun();
      const nestedEndedAt = await markRunEnd();
      const nestedStorePath = resolveSessionStorePathCore(undefined, {
        agentId: nestedRun.childAgentId,
      });
      const nestedSessionId = `session-${nestedRun.runId}`;
      await upsertSessionEntryCore(
        {
          agentId: nestedRun.childAgentId,
          sessionKey: nestedRun.childSessionKey,
          storePath: nestedStorePath,
        },
        { sessionId: nestedSessionId, updatedAt: nestedEndedAt },
      );
      const nestedScope = resolveSqliteTranscriptScope({
        agentId: nestedRun.childAgentId,
        sessionKey: nestedRun.childSessionKey,
        sessionId: nestedSessionId,
        storePath: nestedStorePath,
      });
      expect(() =>
        runOpenClawAgentWriteTransaction(
          () => {
            // Inner nested savepoint transaction (mirrors appendTranscriptMessageSnapshotSync).
            runOpenClawAgentWriteTransaction(
              (innerDb) => {
                appendTranscriptEventInTransaction(innerDb, nestedScope, {
                  type: "message",
                  id: "r30-nested-savepoint-1",
                  timestamp: new Date(nestedEndedAt).toISOString(),
                  message: {
                    role: "assistant",
                    content: [
                      { type: "text", text: "Nested [[CONTINUE_DELEGATE: QR-R30-NESTED]]" },
                    ],
                    api: "messages",
                    provider: "anthropic",
                    model: "claude-test",
                    stopReason: "stop",
                    timestamp: nestedEndedAt,
                    __openclaw: { runId: nestedRun.runId, runTerminal: true },
                  },
                } as never);
              },
              { agentId: nestedRun.childAgentId },
            );
            // Savepoint released! Now competing process commits cleanup BEFORE outer COMMIT.
            const competingDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
            const row = competingDb
              .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
              .get(nestedRun.runId) as { payload_json: string } | undefined;
            const parsed = JSON.parse(row!.payload_json) as Record<string, unknown>;
            parsed.cleanupHandled = true;
            parsed.cleanupCompletedAt = nestedEndedAt + 1;
            competingDb
              .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
              .run(JSON.stringify(parsed), nestedRun.runId);
            competingDb.close();
          },
          { agentId: nestedRun.childAgentId },
        ),
      ).toThrow(/Cannot append continuation delegate bracket to completed subagent run/);
      await closeOpenClawAgentDatabasesForTestAsync();
      const verifyNestedDb = openOpenClawAgentDatabase({
        agentId: nestedRun.childAgentId,
      });
      const nestedCount = verifyNestedDb.db
        .prepare("SELECT count(*) AS cnt FROM transcript_events WHERE session_id = ?")
        .get(nestedSessionId) as { cnt: number };
      expect(nestedCount.cnt).toBe(0);
      await closeOpenClawAgentDatabasesForTestAsync();

      // Round 30 (4b): Existing BEGIN DEFERRED read transaction on shared state.db handle must
      // NOT let a stale snapshot approve a late bracket after another connection committed cleanup.
      const deferredRun = await spawnRun();
      const deferredEndedAt = await markRunEnd();
      const sharedStateDb = openOpenClawStateDatabase().db;
      sharedStateDb.exec("BEGIN DEFERRED");
      try {
        // Pin a stale read snapshot before cleanup commits.
        sharedStateDb.prepare("SELECT count(*) FROM subagent_runs").get();
        // Another connection commits cleanupCompletedAt.
        const writerDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
        const dRow = writerDb
          .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
          .get(deferredRun.runId) as { payload_json: string } | undefined;
        const dParsed = JSON.parse(dRow!.payload_json) as Record<string, unknown>;
        dParsed.cleanupHandled = true;
        dParsed.cleanupCompletedAt = deferredEndedAt + 1;
        writerDb
          .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
          .run(JSON.stringify(dParsed), deferredRun.runId);
        writerDb.close();
        expect(() =>
          withLateSubagentBracketRunIdsStateFence([deferredRun.runId], () => "should-not-run"),
        ).toThrow(/Cannot append continuation delegate bracket to completed subagent run/);
      } finally {
        if (sharedStateDb.isTransaction) {
          sharedStateDb.exec("ROLLBACK");
        }
      }

      // Round 30 (4a): Missing subagent_runs table MUST refuse raw delegate bracket (never allow).
      sharedStateDb.exec("ALTER TABLE subagent_runs RENAME TO subagent_runs_r30_hidden");
      try {
        expect(() =>
          withLateSubagentBracketRunIdsStateFence([deferredRun.runId], () => "should-not-run"),
        ).toThrow(/Cannot verify subagent_runs cleanup state/);
      } finally {
        sharedStateDb.exec("ALTER TABLE subagent_runs_r30_hidden RENAME TO subagent_runs");
      }

      // Round 31 (4a): Existing subagent_runs row with JSON 'null' MUST refuse (never count as not cleaned).
      const origNullPayload = (
        sharedStateDb
          .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
          .get(deferredRun.runId) as { payload_json: string }
      ).payload_json;
      sharedStateDb
        .prepare("UPDATE subagent_runs SET payload_json = 'null' WHERE run_id = ?")
        .run(deferredRun.runId);
      try {
        expect(() =>
          withLateSubagentBracketRunIdsStateFence([deferredRun.runId], () => "should-not-run"),
        ).toThrow(/Invalid subagent_runs payload_json/);
      } finally {
        sharedStateDb
          .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
          .run(origNullPayload, deferredRun.runId);
      }

      // Round 31 (4b): Pre-COMMIT fence refusal rolls back agent.db BEFORE releasing state.db
      // and leaves the agent.db handle open & usable (no double-rollback / handle discard).
      const reusableDb = openOpenClawAgentDatabase({
        agentId: nestedRun.childAgentId,
      });
      expect(reusableDb.db.isOpen).toBe(true);
      expect(reusableDb.db.isTransaction).toBe(false);
      await closeOpenClawAgentDatabasesForTestAsync();

      // Round 31 (2): Atomic check inside writeSubagentRunValuesInDatabase refuses publishing
      // cleanupCompletedAt when a raw delegate bracket is already committed in agent.db.
      const atomicRun = await spawnRun();
      const atomicEndedAt = await markRunEnd();
      await writeRealRunTranscript(atomicRun, atomicEndedAt, [
        "Committed bracket [[CONTINUE_DELEGATE: QR-R31-ATOMIC-PUBLISH-GUARD]]",
      ]);
      const { assertNoCommittedLateBracketBeforeCleanupPublish } =
        await import("../state/late-subagent-bracket-cleanup-guard.worker.js");
      const atomicRow = getSubagentRunByRunId(atomicRun.runId)!;
      expect(() =>
        assertNoCommittedLateBracketBeforeCleanupPublish(sharedStateDb, {
          run_id: atomicRun.runId,
          child_session_key: atomicRun.childSessionKey,
          payload_json: JSON.stringify({
            ...atomicRow,
            execution: {
              ...atomicRow.execution,
              status: "terminal",
              endedAt: atomicEndedAt,
              outcome: { status: "ok" },
            },
            cleanupHandled: true,
            cleanupCompletedAt: atomicEndedAt + 1,
          }),
        }),
      ).toThrow(/committed continuation delegate bracket requires custody/);

      // Round 32 (1): Archive guard detects archived raw delegate bracket (0 hot rows) and
      // refuses publishing cleanupCompletedAt; key-only ordinary session does not throw no-such-table.
      const { createHash } = await import("node:crypto");
      const archGuardRun = await spawnRun();
      const archGuardEndedAt = await markRunEnd();
      const archGuardSessionId = `session-${archGuardRun.runId}`;
      const archGuardLines = [
        JSON.stringify({
          type: "session",
          version: 3,
          id: archGuardSessionId,
          timestamp: new Date(archGuardEndedAt - 20).toISOString(),
        }),
        JSON.stringify({
          type: "message",
          id: "r32-arch-guard-1",
          timestamp: new Date(archGuardEndedAt - 10).toISOString(),
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Archived [[CONTINUE_DELEGATE: QR-R32-ARCH-GUARD]]" }],
            api: "messages",
            provider: "anthropic",
            model: "claude-test",
            stopReason: "stop",
            timestamp: archGuardEndedAt - 10,
            __openclaw: { runId: archGuardRun.runId, runTerminal: true },
          },
        }),
      ].join("\n");
      const archGuardBlob = Buffer.from(archGuardLines, "utf8");
      const archGuardAgentDb = openOpenClawAgentDatabase({
        agentId: archGuardRun.childAgentId,
      });
      archGuardAgentDb.db
        .prepare(
          `INSERT INTO session_transcript_archives
            (session_id, generation, session_key, reason, encoding, archive_blob, archive_sha256, archive_name, created_at, published_at)
           VALUES (?, ?, ?, 'deleted', 'identity', ?, ?, ?, ?, ?)`,
        )
        .run(
          archGuardSessionId,
          `gen-${archGuardRun.runId}`,
          archGuardRun.childSessionKey,
          archGuardBlob,
          createHash("sha256").update(archGuardBlob).digest("hex"),
          `${archGuardSessionId}.deleted.jsonl`,
          archGuardEndedAt,
          archGuardEndedAt,
        );
      await closeOpenClawAgentDatabasesForTestAsync();
      const archGuardRow = getSubagentRunByRunId(archGuardRun.runId)!;
      expect(() =>
        assertNoCommittedLateBracketBeforeCleanupPublish(sharedStateDb, {
          run_id: archGuardRun.runId,
          child_session_key: archGuardRun.childSessionKey,
          payload_json: JSON.stringify({
            ...archGuardRow,
            execution: {
              ...archGuardRow.execution,
              status: "terminal",
              endedAt: archGuardEndedAt,
              outcome: { status: "ok" },
            },
            cleanupHandled: true,
            cleanupCompletedAt: archGuardEndedAt + 1,
          }),
        }),
      ).toThrow(/committed continuation delegate bracket requires custody/);

      // Round 33: Two logical keys sharing one physical session window — second key takes
      // ownership of session_windows, yet key-only cleanup guard on key 1 MUST still resolve
      // key 1's current_session_id from session_nodes and refuse publishing cleanupCompletedAt.
      const sharedRun = await spawnRun();
      const sharedEndedAt = await markRunEnd();
      const sharedStorePath = resolveSessionStorePathCore(undefined, {
        agentId: sharedRun.childAgentId,
      });
      await writeRealRunTranscript(sharedRun, sharedEndedAt, [
        "Shared window [[CONTINUE_DELEGATE: QR-R33-SHARED-WINDOW]]",
      ]);
      const sharedSessionId = (await loadSessionEntryByKey(sharedRun.childSessionKey))!.sessionId;
      // Upsert a second logical key pointing to the exact same physical sessionId.
      await upsertSessionEntryCore(
        {
          agentId: sharedRun.childAgentId,
          sessionKey: `agent:${sharedRun.childAgentId}:shared-alias-${sharedRun.runId}`,
          storePath: sharedStorePath,
        },
        { sessionId: sharedSessionId, updatedAt: sharedEndedAt + 1 },
      );
      const sharedRow = getSubagentRunByRunId(sharedRun.runId)!;
      // Strip explicit sessionId hints so the guard must resolve from logical session_nodes.
      const keyOnlyPayload = {
        ...sharedRow,
        childSessionIdentity: undefined,
        execution: {
          ...sharedRow.execution,
          transcriptTarget: undefined,
          status: "terminal",
          endedAt: sharedEndedAt,
          outcome: { status: "ok" },
        },
        cleanupHandled: true,
        cleanupCompletedAt: sharedEndedAt + 2,
      };
      expect(() =>
        assertNoCommittedLateBracketBeforeCleanupPublish(sharedStateDb, {
          run_id: sharedRun.runId,
          child_session_key: sharedRun.childSessionKey,
          payload_json: JSON.stringify(keyOnlyPayload),
        }),
      ).toThrow(/committed continuation delegate bracket requires custody/);
    },
  );

  it(
    "refuses to record absent from silent/empty display disposition when raw parts hide a delegate bracket, survives restart and real pre-wake path, flags unresolved agentId unavailable, and clears presence on steer replacement",
    { timeout: 35_000 },
    async () => {
      // 1. Real display projection: a bracket-only assistant reply projects to { disposition: "empty" }.
      const task = "QR-HIDDEN-IN-EMPTY-DISPLAY";
      const rawBracketReply = `[[CONTINUE_DELEGATE: ${task}]]`;
      const projected = prepareTerminalAssistantReply({
        content: [{ type: "text", text: rawBracketReply }],
        stopReason: "stop",
      });
      expect(projected.terminalReply).toEqual({ disposition: "empty" });

      // Drive the REAL completion writer with the projected empty display disposition + real SQLite raw transcript.
      const parentRun = await spawnRun();
      const childRun = await spawnRun({
        requester: {
          sessionKey: parentRun.childSessionKey,
          agentId: parentRun.childAgentId,
          queueKey: parentRun.childSessionKey,
        },
      });
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(parentRun, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      await endRun(childRun, runEndedAt - 1, "child finished");
      await waitFor(() => getSubagentRunByRunId(childRun.runId)?.cleanupHandled === true, 10_000);
      await settle(200);

      // Write the REAL raw bracket-only message to SQLite, then emit the projected empty terminalReply.
      await writeRealRunTranscript(parentRun, runEndedAt, [rawBracketReply]);
      gatewayState.waitResults.set(parentRun.runId, {
        status: "ok",
        startedAt: parentRun.startedAt,
        endedAt: runEndedAt,
      });
      // Arm a fault on first attempt so we can assert presence stays unknown (NEVER "absent") and restart.
      custodyFault.recordId = parentRun.bracketRecordId;
      custodyFault.at = "before";
      emitAgentEvent({
        runId: parentRun.runId,
        stream: "lifecycle",
        sessionKey: parentRun.childSessionKey,
        data: {
          phase: "end",
          startedAt: parentRun.startedAt,
          endedAt: runEndedAt,
          terminalReply: projected.terminalReply,
        },
      });
      await waitFor(
        () => getSubagentRunByRunId(parentRun.runId)?.execution.status === "terminal",
        10_000,
      );
      await settle(200);

      // "absent" MUST BE REFUSED: presence stays undefined (unknown), never derived from display disposition.
      expect(getSubagentRunByRunId(parentRun.runId)?.continuationBracketPresence).toBeUndefined();

      // Close BOTH agent transcript SQLite DBs and state DB, mark wakeOnDescendantSettle=true and unmarked,
      // then reopen across restart and run through the REAL pre-wake path.
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await closeOpenClawAgentDatabasesForTestAsync();
      await closeOpenClawStateDatabaseAsync();
      const postDb = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      const row = postDb
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(parentRun.runId) as { payload_json: string } | undefined;
      const parsed = JSON.parse(row!.payload_json) as Record<string, unknown>;
      expect(parsed.continuationBracketPresence).toBeUndefined();
      parsed.wakeOnDescendantSettle = true;
      delete parsed.suppressCompletionDelivery;
      delete parsed.continuationElectionPending;
      delete parsed.cleanupCompletedAt;
      parsed.cleanupHandled = false;
      postDb
        .prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
        .run(JSON.stringify(parsed), parentRun.runId);
      postDb.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(parentRun.runId) !== undefined, 5_000);
      // Cold-start selection must discover the unmarked empty-display run (conservative read).
      expect(
        selectPendingRequesterCompletionRuns(
          rootRequester.sessionKey,
          rootRequester.agentId,
          true,
        ).some((candidate) => candidate.runId === parentRun.runId),
      ).toBe(true);

      const restored = getSubagentRunByRunId(parentRun.runId)!;
      subagentRuns.bindCompletionAuthority(restored, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(parentRun.runId);
      await waitFor(
        async () =>
          (await readCustodyRecordForTest(parentRun.bracketRecordId))?.status === "failed",
        10_000,
      );
      await settle(200);
      expect(descendantWakeStub.wokeCallsByRunId.get(parentRun.runId)).toBe(1);
      expect(await readCustodyRecordForTest(parentRun.bracketRecordId)).toMatchObject({
        status: "failed",
      });
      expect(await receiptRows(parentRun)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);

      // 2. Empty-display run with UNAVAILABLE raw transcript stays unknown and blocks wake/retirement.
      const unavailParent = await spawnRun();
      const unavailChild = await spawnRun({
        requester: {
          sessionKey: unavailParent.childSessionKey,
          agentId: unavailParent.childAgentId,
          queueKey: unavailParent.childSessionKey,
        },
      });
      const unavailEndedAt = await markRunEnd();
      await endRun(unavailChild, unavailEndedAt - 1, "child finished");
      await waitFor(
        () => getSubagentRunByRunId(unavailChild.runId)?.cleanupHandled === true,
        10_000,
      );
      await settle(200);
      const unavailEntry = getSubagentRunByRunId(unavailParent.runId)!;
      subagentRuns.set(unavailParent.runId, {
        ...unavailEntry,
        wakeOnDescendantSettle: true,
        execution: {
          ...unavailEntry.execution,
          status: "terminal",
          endedAt: unavailEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: null,
          terminalReply: { disposition: "empty" },
        },
      });
      let unavailMarked = 0;
      const unavailOutcome = await runSubagentAnnounceFlow({
        childSessionKey: unavailParent.childSessionKey,
        childAgentId: unavailParent.childAgentId,
        childRunId: unavailParent.runId,
        requesterSessionKey: rootRequester.sessionKey,
        requesterAgentId: rootRequester.agentId,
        task: unavailParent.task,
        timeoutMs: 30_000,
        cleanup: "keep",
        endedAt: unavailEndedAt,
        outcome: { status: "ok" },
        wakeOnDescendantSettle: true,
        terminalReply: { disposition: "empty" },
        onContinuationElectionUnresolved: () => {
          unavailMarked += 1;
        },
      });
      expect(unavailOutcome).toBe("election_unresolved");
      expect(unavailMarked).toBe(1);
      expect(descendantWakeStub.wokeCallsByRunId.get(unavailParent.runId) ?? 0).toBe(0);
      expect(getSubagentRunByRunId(unavailParent.runId)).toBeDefined();

      // 3. Unresolved child agent ID must return authoritativeSourceUnavailable=true.
      const unresolvedChild = {
        ...unavailEntry,
        childAgentId: undefined,
        childSessionKey: "malformed-session-key",
        execution: {
          ...unavailEntry.execution,
          status: "terminal" as const,
          endedAt: unavailEndedAt,
          outcome: { status: "ok" as const },
          transcriptTarget: undefined,
        },
        completion: {
          required: true,
          resultText: "Plain visible answer.",
          terminalReply: { disposition: "visible" as const, text: "Plain visible answer." },
        },
      };
      const unresolvedResult = await readSubagentRunAnnounceResult(
        unresolvedChild,
        () => unresolvedChild,
      );
      expect(unresolvedResult.authoritativeSourceUnavailable).toBe(true);

      // 4. Legacy persisted visible "absent" row still gets conservative cold-start selection
      //    and steer replacement clears continuationBracketPresence on the successor.
      const legacyRun = await spawnRun();
      const legacyEndedAt = await markRunEnd();
      const legacyEntry = getSubagentRunByRunId(legacyRun.runId)!;
      subagentRuns.set(legacyRun.runId, {
        ...legacyEntry,
        execution: {
          ...legacyEntry.execution,
          status: "terminal",
          endedAt: legacyEndedAt,
          outcome: { status: "ok" },
        },
        completion: {
          required: true,
          resultText: "Legacy visible",
          terminalReply: { disposition: "visible", text: "Legacy visible" },
        },
        continuationBracketPresence: "absent",
        cleanupCompletedAt: undefined,
      });
      const successorRunId = `${legacyRun.runId}-steer-next`;
      expect(
        await replaceSubagentRunAfterSteerCore({
          previousRunId: legacyRun.runId,
          nextRunId: successorRunId,
          runTimeoutSeconds: 60,
        }),
      ).toBe(true);
      const successor = getSubagentRunByRunId(successorRunId);
      expect(successor).toBeDefined();
      expect(successor?.continuationBracketPresence).toBeUndefined();
      expect(successor?.continuationElectionPending).toBeUndefined();
    },
  );

  it(
    "honors a committed quarantine decision across a post-election throw and restart with no duplicate dispatch or second receipt",
    { timeout: 35_000 },
    async () => {
      const run = await spawnRun();
      const task = "QR-POST-DECISION-THROW";
      await queueToolDelegate(run, "QR-POST-DECISION-TOOL");
      const runEndedAt = await markRunEnd();
      const earlier = await writeEarlierBuildToolRow(run, task);
      await closeOpenClawStateDatabaseAsync();
      const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
      db.prepare(
        "UPDATE continuation_records SET status = 'succeeded', ended_at = ?, phase = 'Already dispatched' WHERE record_id = ?",
      ).run(runEndedAt + 1, earlier.recordId);
      db.close();
      resetContinuationCustodyProjection();
      await hydrateContinuationCustody();

      const findings = `R done [[CONTINUE_DELEGATE: ${task}]]`;
      // Let quarantine commit durably on attempt 1, then throw right after commit ("after" fault)
      // before coordinateSubagentContinuation finishes.
      custodyFault.recordId = run.bracketRecordId;
      custodyFault.at = "after";

      await endRun(run, runEndedAt, findings);
      await waitFor(() => custodyFault.at === undefined, 10_000);
      await settle(200);

      const committedHold = await readCustodyRecordForTest(run.bracketRecordId);
      expect(committedHold).toMatchObject({ status: "failed", revision: 0 });
      expect(await receiptRows(run)).toHaveLength(1);

      // Restart after the throw: recovery honors the committed decision with no second receipt or dispatch.
      await resetSubagentRegistryForTests({ persist: false });
      await restartGateway();
      await initSubagentRegistry();
      await waitFor(() => getSubagentRunByRunId(run.runId) !== undefined, 5_000);
      const restored = getSubagentRunByRunId(run.runId)!;
      const callsBeforeResume = coordinatorTracker.callsByRunId.get(run.runId) ?? 0;
      subagentRuns.bindCompletionAuthority(restored, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
        run: <T>(fn: () => T) => fn(),
        runWithRequester: <T>(fn: () => T) => fn(),
        release: () => {},
      } as never);
      resumeSubagentRun(run.runId);
      await waitFor(
        () => (coordinatorTracker.callsByRunId.get(run.runId) ?? 0) >= callsBeforeResume + 1,
        10_000,
      );
      await settle(200);

      expect(coordinatorTracker.callsByRunId.get(run.runId)).toBe(callsBeforeResume + 1);
      expect(await readCustodyRecordForTest(run.bracketRecordId)).toEqual(committedHold);
      expect(getSubagentRunByRunId(run.runId)?.continuationElectionPending).toBeUndefined();
      expect(await receiptRows(run)).toHaveLength(1);
      expect(dispatchesOf(task)).toBe(0);
    },
  );

  it("does not emit bracketElectionResolved on a non-durable policy rejection", async () => {
    const run = await spawnRun();
    const runEndedAt = await markRunEnd();
    const result = await coordinateSubagentContinuation({
      cfg: makeConfig(),
      childSessionKey: run.childSessionKey,
      childAgentId: run.childAgentId,
      childRunId: run.runId,
      childRunEndedAt: runEndedAt,
      targetRequesterSessionKey: rootRequester.sessionKey,
      targetRequesterAgentId: rootRequester.agentId,
      targetRequesterOrigin: { channel: "discord", to: "chan-root" },
      task: run.task,
      findings: "R done [[CONTINUE_DELEGATE: QR-POLICY-REJECT | target=agent:main:elsewhere]]",
      skipAnnounceDelivery: false,
      loadEntry: async (sessionKey) => await loadSessionEntryByKey(sessionKey),
      invalidateSessionEntry: () => {},
    });
    await settle(200);
    // Cross-session rejection writes no durable custody record keyed to the bracket,
    // so it must not claim bracketElectionResolved: true.
    expect(result.bracketElectionResolved).toBeUndefined();
    expect(await readCustodyRecordForTest(run.bracketRecordId)).toBeUndefined();
    expect(dispatchesOf("QR-POLICY-REJECT")).toBe(0);
  });

  it("dates post-reconcile retention from the decision time so a long-held cancellation is not pruned immediately and replayed into a second dispatch", async () => {
    const { run, findings } = await quarantineRun({ task: "QR-LONG-HOLD" });
    const decisionTime = Date.now() + 10 * DAY_MS;

    // Prune while held past 7 days: the bare row may be gone, the held row stays.
    await maintainContinuationCustody({ aliveSince: Date.now(), now: decisionTime });
    expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
      status: "failed",
    });

    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(decisionTime);
    try {
      expect(
        await runCommand(`/continuations reconcile ${run.bracketRecordId}`, {
          sessionKey: rootSessionKey,
          agentId: "main",
        }),
      ).toContain(`${run.bracketRecordId} → reconciled: cancelled without dispatch`);
    } finally {
      nowSpy.mockRestore();
    }

    // One day after the decision, upkeep must keep the reconciled cancellation.
    await maintainContinuationCustody({
      aliveSince: decisionTime,
      now: decisionTime + DAY_MS,
    });
    expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
      status: "cancelled",
      endedAt: decisionTime,
    });

    // A terminal replay after upkeep must still see the cancellation and never dispatch again.
    await expect(replayElection(run, findings)).resolves.toMatchObject({
      originDelegateFlowStatus: "cancelled",
    });
    await settle(200);
    expect(dispatchesOf("QR-LONG-HOLD")).toBe(1);
  });

  it("refuses to report a quarantine-phase failed record whose hold is missing as already-reconciled", async () => {
    const { run } = await quarantineRun({ task: "QR-MISSING-HOLD" });
    const held = await readCustodyRecordForTest(run.bracketRecordId);
    expect(held).toBeDefined();

    // Simulate a missing hold on a quarantine-phase failed record (not cancelled/reconciled).
    await closeOpenClawStateDatabaseAsync();
    const db = new DatabaseSync(resolveContinuationCustodyDatabasePath());
    db.prepare(
      "UPDATE continuation_records SET ended_at = created_at, terminal_notice_pending = NULL WHERE record_id = ?",
    ).run(run.bracketRecordId);
    db.close();
    resetContinuationCustodyProjection();
    await hydrateContinuationCustody();

    const reply = await runCommand(`/continuations reconcile ${run.bracketRecordId}`, {
      sessionKey: rootSessionKey,
      agentId: "main",
    });
    expect(reply).not.toContain("already-reconciled");
    expect(reply).toContain(`${run.bracketRecordId} → hold missing (not reconciled)`);
  });

  it("holds a bare legacy bracket row written in the same millisecond as runEndedAt without a second dispatch", async () => {
    const run = await spawnRun();
    const task = "QR-EQUAL-MS";
    const runEndedAt = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(runEndedAt);
    const earlier = await writeEarlierBuildToolRow(run, task);
    now.mockRestore();
    expect(earlier.createdAt).toBe(runEndedAt);

    expect(
      await findContinuationBracketDelegateFlow(run.childSessionKey, {
        originRunId: run.runId,
        task,
        runEndedAt,
      }),
    ).toMatchObject({
      kind: "quarantined",
      ambiguous: [{ recordId: earlier.recordId }],
    });

    const findings = `R done [[CONTINUE_DELEGATE: ${task}]]`;
    await endRun(run, runEndedAt, findings);
    await waitQuietly(() => dispatchesOf(task) > 0);
    await settle(200);

    expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
      kind: "delegate",
      status: "failed",
    });
    expect(dispatchesOf(task)).toBe(1);
    expect(await receiptRows(run)).toHaveLength(1);

    await expect(replayElection(run, findings)).resolves.toMatchObject({
      originDelegateFlowStatus: "failed",
    });
    await settle(200);
    expect(dispatchesOf(task)).toBe(1);
  });

  it("still elects the bracket when a bare legacy row carrying its task was recorded before runEndedAt", async () => {
    const run = await spawnRun();
    const task = "QR-BEFORE-END";
    const runEndedAt = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(runEndedAt - 1);
    const earlier = await writeEarlierBuildToolRow(run, task);
    now.mockRestore();
    expect(earlier.createdAt).toBe(runEndedAt - 1);

    const findings = `R done [[CONTINUE_DELEGATE: ${task}]]`;
    await endRun(run, runEndedAt, findings);
    await waitQuietly(() => dispatchesOf(task) >= 2);
    await settle(200);

    expect(await readCustodyRecordForTest(run.bracketRecordId)).toMatchObject({
      kind: "delegate",
      status: "succeeded",
    });
    expect(dispatchesOf(task)).toBe(2);
    expect(await receiptRows(run)).toEqual([]);
  });

  it.for<{ order: string; rows: (run: Run) => Promise<ContinuationRecord[]> }>([
    {
      order: "a new-writer tool row ahead of a later bare row",
      rows: async (run) => [
        await queueToolDelegate(run, "QR-FIFO-A"),
        await writeEarlierBuildToolRow(run, "QR-FIFO-B"),
      ],
    },
    {
      order: "a new-writer tool row ahead of its run's bracket",
      rows: async (run) => [
        await queueToolDelegate(run, "QR-FIFO-A"),
        await enqueuePendingDelegate(
          run.childSessionKey,
          { task: "QR-FIFO-B", originRunId: run.runId },
          { recordId: run.bracketRecordId },
        ),
      ],
    },
  ])(
    "within one process, dispatches $order first when both share a creation time and one slot is free",
    async ({ rows }) => {
      const run = await spawnRun();
      const createdAt = Date.now();
      const now = vi.spyOn(Date, "now").mockReturnValue(createdAt);
      const [first, second] = await rows(run);
      now.mockRestore();
      expect([first?.createdAt, second?.createdAt]).toEqual([createdAt, createdAt]);

      setRuntimeConfigSnapshot(makeConfig({ maxDelegatesPerTurn: 1 }));
      await recoverPendingContinuationDelegates({
        queuedCreatedAtOrBefore: Date.now(),
        includeRunningUpdatedAtOrBefore: Date.now(),
      });
      await waitQuietly(() => dispatchesOf("QR-FIFO-A") + dispatchesOf("QR-FIFO-B") > 0);
      await settle(200);

      expect([dispatchesOf("QR-FIFO-A"), dispatchesOf("QR-FIFO-B")]).toEqual([1, 0]);
      expect((await readCustodyRecordForTest(second!.recordId))?.failureReason).toContain(
        "maxDelegatesPerTurn",
      );
      expect(first?.recordId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-continuation-tool$/,
      );
    },
  );

  // Documented cross-process / cross-build equal-millisecond FIFO residual:
  // `uuidv7()` is monotonic only within one process, so separate processes at the
  // same millisecond draw independent random sequences and may reverse under
  // `ORDER BY created_at, record_id`. Advancing `created_at` on the new writer
  // alone (`T + 1`) makes rollback ordering strictly worse (a rolled-back old
  // writer at wall-clock `T` always sorts before `T + 1`).
  it.for<{
    label: string;
    seed: number;
    tsOffsetA: number;
    expectedDispatches: [number, number];
  }>([
    {
      label: "equal-ms old-after-new reversal when separate processes draw idB < idA (seed 2)",
      seed: 2,
      tsOffsetA: 0,
      expectedDispatches: [0, 1],
    },
    {
      label:
        "advanced-new counterexample where bumping new A to T+1 reverses a seed that preserved FIFO at equal T (seed 1)",
      seed: 1,
      tsOffsetA: 1,
      expectedDispatches: [0, 1],
    },
  ])(
    "documents the separate-process equal-millisecond FIFO residual: $label",
    async ({ seed, tsOffsetA, expectedDispatches }) => {
      const uuidModulePath = resolve(
        process.cwd(),
        "packages/agent-core/src/harness/session/uuid.ts",
      );
      const generateInSeparateProcess = (
        role: "new" | "old",
        timestamp: number,
        procSeed: number,
      ) =>
        execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `
            import fs from "node:fs";
            import { stripTypeScriptTypes } from "node:module";
            const [uuidPath, role, tsStr, seedStr] = process.argv.slice(1);
            Date.now = () => Number(tsStr);
            let state = (Number(seedStr) >>> 0) || 1;
            const nextU32 = () => {
              state = (state + 0x6d2b79f5) >>> 0;
              let t = Math.imul(state ^ (state >>> 15), 1 | state);
              t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
              return (t ^ (t >>> 14)) >>> 0;
            };
            Object.defineProperty(globalThis, "crypto", {
              configurable: true,
              value: {
                getRandomValues(arr) {
                  for (let i = 0; i < arr.length; i++) arr[i] = nextU32() & 0xff;
                  return arr;
                },
              },
            });
            const src = stripTypeScriptTypes(fs.readFileSync(uuidPath, "utf8"));
            const { uuidv7 } = await import("data:text/javascript," + encodeURIComponent(src));
            const base = uuidv7();
            process.stdout.write(role === "new" ? base + "-continuation-tool" : base);
            `,
            uuidModulePath,
            role,
            String(timestamp),
            String(procSeed),
          ],
          { encoding: "utf8" },
        ).trim();

      const run = await spawnRun();
      const baseMs = Date.now() - 10;
      const seedA = (seed * 2654435761 + 101) >>> 0;
      const seedB = (seed * 2654435761 + 202) >>> 0;
      const idA = generateInSeparateProcess("new", baseMs + tsOffsetA, seedA);
      const idB = generateInSeparateProcess("old", baseMs, seedB);

      const now = vi.spyOn(Date, "now");
      now.mockReturnValue(baseMs + tsOffsetA);
      await enqueuePendingDelegate(
        run.childSessionKey,
        { task: "QR-RESIDUAL-A", originRunId: run.runId },
        { recordId: idA },
      );
      now.mockReturnValue(baseMs);
      await enqueuePendingDelegate(
        run.childSessionKey,
        { task: "QR-RESIDUAL-B", originRunId: run.runId },
        { recordId: idB },
      );
      now.mockRestore();

      setRuntimeConfigSnapshot(makeConfig({ maxDelegatesPerTurn: 1 }));
      await recoverPendingContinuationDelegates({
        queuedCreatedAtOrBefore: Date.now(),
        includeRunningUpdatedAtOrBefore: Date.now(),
      });
      await waitQuietly(() => dispatchesOf("QR-RESIDUAL-A") + dispatchesOf("QR-RESIDUAL-B") > 0);
      await settle(200);

      expect([dispatchesOf("QR-RESIDUAL-A"), dispatchesOf("QR-RESIDUAL-B")]).toEqual(
        expectedDispatches,
      );
    },
  );
});
