import { afterEach, expect, it, vi } from "vitest";
import { captureAgentHarnessCompletionCustody } from "../agents/agent-harness-completion-custody.js";
import { createAgentHarnessCompletionScope } from "../agents/agent-harness-completion-scope.js";
import { addSession } from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../agents/bash-process-registry.test-support.js";
import { maybeNotifyOnExit } from "../agents/bash-tools.exec-notify.js";
import { settleExecProcessExit } from "../agents/bash-tools.exec-settlement.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import type { SessionEventOutcome } from "../auto-reply/reply/session-event-contract.js";
import * as sessionEventHandoff from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  loadExactSessionEntry,
  patchSessionEntryCore,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { SessionTranscriptWriterClaimReboundError } from "../config/sessions/session-transcript-writer-claim-error.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { chatRef } from "../sessions/chat-ref.js";
import { shouldWake } from "../sessions/owed.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createAgentDatabaseStartupObservation } from "../state/agent-database-startup-observation.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { startGatewayMaintenanceTimers } from "./server-maintenance.js";
import { captureOperatorToolGatewayContinuationContext } from "./server-plugin-in-process-authority.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import {
  createSessionRowProjectionFixture,
  seedProjectionRow,
  withSessionRowProjectionState,
} from "./session-row-projection.test-support.js";
import { sweepUnreachableSessionYields } from "./session-yield-sweep.js";
import { createGatewayMaintenanceStateForTest } from "./test-helpers.maintenance-state.js";

// mock-isolation: This scheduler regression does not own device-pair expiry workers.
vi.mock("../infra/device-bootstrap.js", () => ({
  startDevicePairSetupMaintenance: vi.fn(async () => 0),
}));

afterEach(() => {
  resetProcessRegistryForTests();
  vi.restoreAllMocks();
});

it.for([
  "direct",
  "kept-child",
  "pending-child",
  "retained-continuation",
  "native-child",
  "exec-completion",
  "restart-recovery",
] as const)("settles only an unreachable parked lifecycle (%s)", (shape) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = "agent:main:subagent:kept-synthetic";
    const runId = "direct-human-followup";
    const target = {
      agentId: "main",
      sessionKey,
      sessionId: "kept-synthetic",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    await replaceSessionEntry(target, {
      sessionId: target.sessionId,
      updatedAt: 100,
      lifecycleRevision: "synthetic-revision",
      activeWriterRunId: runId,
      ...(shape !== "direct" ? { createdVia: "spawn" as const, spawnedBy: "agent:main:main" } : {}),
    });
    for (const event of [
      { ts: 100, data: { phase: "start", startedAt: 100 } },
      {
        ts: 120,
        data: { phase: "end", yielded: true, livenessState: "paused", stopReason: "end_turn" },
      },
    ]) {
      await persistGatewaySessionLifecycleEvent({
        sessionKey,
        agentId: "main",
        event: { ...event, runId, sessionId: target.sessionId },
      });
    }
    if (shape === "restart-recovery") {
      await patchSessionEntryCore(target, () => ({ resumeAfterRestart: { sourceRunId: runId } }));
    }
    const entry = loadExactSessionEntry(target)!.entry;
    expect(entry.status).toBeUndefined();
    expect(subagentRuns.get(runId)).toBeUndefined();
    subagentRuns.set(
      "completed-original-task",
      createSubagentRunRecord({
        runId: "completed-original-task",
        childSessionKey: sessionKey,
        childAgentId: "main",
        cleanup: "keep",
        execution: { status: "terminal", endedAt: 90, outcome: { status: "ok" } },
        delivery: { status: "delivered" },
        cleanupCompletedAt: 95,
      }),
    );
    if (shape === "pending-child") {
      subagentRuns.set(
        "synthetic-grandchild",
        createSubagentRunRecord({
          runId: "synthetic-grandchild",
          childSessionKey: "agent:main:subagent:grandchild",
          childAgentId: "main",
          requesterSessionKey: sessionKey,
          requesterAgentId: "main",
          expectsCompletionMessage: true,
          execution: { status: "running", startedAt: 110 },
          requesterSettleWake: {
            status: "pending",
            attemptCount: 0,
            requesterYieldBatch: true,
            requesterRunId: runId,
            batchRunIds: ["synthetic-grandchild"],
          },
        }),
      );
    }
    const context = createContext([], () => cfg);
    const resolveGatewayContext = () => context;
    context.resolveGatewayContext = resolveGatewayContext;
    const projection = createSessionRowProjectionFixture({
      cfg,
      store: { [sessionKey]: entry },
      storePath: target.storePath,
    });
    bindSessionRowProjection(context, () => projection);
    const lockedMethods = new Set(["chat.send"]);
    const recovered = createDeferredCore();
    const accessRetry = Object.assign(async () => {}, { settled: Promise.resolve() });
    const deferred = new Map<string, typeof accessRetry | (() => Promise<void>)>([
      [sessionKey, accessRetry],
    ]);
    if (shape === "restart-recovery") {
      context.unavailableGatewayMethods = lockedMethods;
      context.agentDatabaseStartup = createAgentDatabaseStartupObservation(
        new Map(),
        new AbortController().signal,
      );
    }
    const execCompletion =
      shape === "exec-completion" ? createDeferredCore<SessionEventOutcome>() : undefined;
    const execAccepted = createDeferredCore<{ ok: true }>();
    if (execCompletion) {
      vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost").mockReturnValue({
        id: "synthetic-exec-completion",
        cancel: () => true,
        accepted: execAccepted.promise,
        settled: execCompletion.promise,
      });
      const process = createProcessSessionFixture({ id: "synthetic-command", backgrounded: true });
      Object.assign(process, {
        agentId: "main",
        sessionKey,
        resumesYieldedRun: true,
        finalizing: true,
        notifySessionTarget: {
          agentId: "main",
          sessionKey,
          sessionId: target.sessionId,
          storePath: target.storePath,
          generation: "synthetic",
        },
      });
      addSession(process);
      await settleExecProcessExit({
        session: process,
        outcome: {
          status: "completed",
          exitCode: 0,
          exitSignal: null,
          durationMs: 1,
          aggregated: "",
          timedOut: false,
        },
        notifyOnExit: (session, status) => maybeNotifyOnExit(session, status, true),
        failureOutcome: (error) => {
          throw error;
        },
      });
      expect(process.sessionKey).toBeUndefined();
      expect(process.notifyOnExitRemoval).toBeDefined();
    }
    const retained =
      shape === "retained-continuation" || shape === "native-child"
        ? await withPluginRuntimeGatewayRequestScope(
            { context, resolveGatewayContext, isWebchatConnect: () => false },
            () =>
              shape === "native-child"
                ? captureAgentHarnessCompletionCustody(
                    createAgentHarnessCompletionScope({
                      requesterSessionKey: sessionKey,
                      requesterAgentId: "main",
                      gatewayContextResolver: resolveGatewayContext,
                    }),
                  )
                : captureOperatorToolGatewayContinuationContext({ sessionKey, agentId: "main" }),
          )
        : undefined;
    const clock = createGatewaySchedulerClock();
    const timers = startGatewayMaintenanceTimers({
      ...createGatewayMaintenanceStateForTest(),
      scheduler: createTestGatewayScheduler(clock.clock),
      resolveGatewayContext,
    });
    try {
      await clock.advanceBy(60_000);
      const settled = loadExactSessionEntry(target)!.entry;
      if (
        shape === "pending-child" ||
        shape === "retained-continuation" ||
        shape === "native-child" ||
        shape === "exec-completion" ||
        shape === "restart-recovery"
      ) {
        expect(settled.status).toBeUndefined();
        if (shape === "restart-recovery") {
          context.agentDatabaseStartup!.registerInputRecovery("main", {
            sessions: new Map(),
            completion: recovered.promise,
            deferred,
          });
          lockedMethods.clear();
          await clock.advanceBy(60_000);
          expect(loadExactSessionEntry(target)!.entry.status).toBeUndefined();
          recovered.resolve();
          await recovered.promise;
          await clock.advanceBy(60_000);
          expect(loadExactSessionEntry(target)!.entry.status).toBeUndefined();
          deferred.set(sessionKey, async () => {});
          await clock.advanceBy(60_000);
          expect(loadExactSessionEntry(target)!.entry.status).toBe("failed");
        }
        if (retained) {
          expect(retained).toBeDefined();
          retained!.release();
          await clock.advanceBy(60_000);
          expect(loadExactSessionEntry(target)!.entry.status).toBe("failed");
        }
        if (execCompletion) {
          execCompletion.resolve({
            status: "cancelled",
            executionStarted: false,
            delivered: false,
          });
          await execCompletion.promise;
          await vi.waitFor(async () => expect(await shouldWake(chatRef(target))).toBe(false), {
            timeout: 10_000,
          });
          await clock.advanceBy(60_000);
          expect(loadExactSessionEntry(target)!.entry.status).toBe("failed");
        }
      } else {
        expect(settled.status).toBe("failed");
        expect(settled.lastRunError).toContain("no registered continuation");
        expect(settled.lastRunError).not.toContain("restarted");
      }
    } finally {
      execAccepted.resolve({ ok: true });
      execCompletion?.resolve({ status: "cancelled", executionStarted: false, delivered: false });
      await execCompletion?.promise;
      await timers.stopPeriodicTasks();
      await timers.skillUsageCleanup();
      retained?.release();
      subagentRuns.delete("completed-original-task");
      subagentRuns.delete("synthetic-grandchild");
      projection.dispose();
    }
  }),
);

it("settles other parked sessions when a writer changes before a failure receipt", () =>
  withSessionRowProjectionState(async (create) => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const waiters = ["first", "second"].map((name) =>
      seedProjectionRow(name, {
        lifecycleRunId: name,
        activeWriterRunId: name,
        lifecycleRevision: name,
        endedAt: 100,
      }),
    );
    const projection = await create({ cfg, modelCatalog: [] });
    const context = createContext([], () => cfg);
    const resolveGatewayContext = () => context;
    context.resolveGatewayContext = resolveGatewayContext;
    bindSessionRowProjection(context, () => projection);

    let replacement: Promise<unknown> | undefined;
    let claimedKey: string | undefined;
    const unsubscribe = sessionChanges.subscribe((change) => {
      if (!("sessionKey" in change)) {
        return;
      }
      const row = waiters.find(({ scope }) => scope.sessionKey === change.sessionKey);
      if (!row) {
        return;
      }
      unsubscribe();
      claimedKey = row.scope.sessionKey;
      replacement = patchSessionEntryCore(row.target, () => ({ activeWriterRunId: "successor" }));
    });
    try {
      await expect(
        sweepUnreachableSessionYields(resolveGatewayContext, new AbortController().signal),
      ).rejects.toThrow(SessionTranscriptWriterClaimReboundError);
    } finally {
      unsubscribe();
      await replacement;
    }
    expect(claimedKey).toBeDefined();
    for (const { target } of waiters) {
      const entry = loadExactSessionEntry(target)?.entry;
      if (target.sessionKey === claimedKey) {
        expect(entry?.activeWriterRunId).toBe("successor");
      } else {
        expect(entry?.lastRunError).toContain("no registered continuation");
      }
    }
  }));

it.each(["final delivery", "a newer writer"])("revisits parked rows after %s clears", (blocker) =>
  withSessionRowProjectionState(async (create) => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const ordinary = seedProjectionRow("ordinary");
    const waiter = seedProjectionRow("waiter", {
      lifecycleRunId: "parked-run",
      activeWriterRunId: blocker === "a newer writer" ? "successor" : "parked-run",
      lifecycleRevision: "parked-revision",
      endedAt: 100,
      pendingFinalDelivery:
        blocker === "final delivery" ? { kind: "transport-only", createdAt: 100 } : undefined,
    });
    const projection = await create({ cfg, modelCatalog: [] });
    const context = createContext([], () => cfg);
    const resolveGatewayContext = () => context;
    context.resolveGatewayContext = resolveGatewayContext;
    bindSessionRowProjection(context, () => projection);
    const select = vi.spyOn(projection, "selectEntries");
    const sweep = async () => {
      select.mockClear();
      await sweepUnreachableSessionYields(resolveGatewayContext, new AbortController().signal);
      return select.mock.results.flatMap((result) =>
        result.type === "return" ? result.value.map(({ key }) => key) : [],
      );
    };
    expect(await sweep()).toEqual(
      expect.arrayContaining([ordinary.scope.sessionKey, waiter.scope.sessionKey]),
    );
    expect(await sweep()).toEqual([]);
    await replaceSessionEntry(ordinary.target, { ...ordinary.entry, updatedAt: 200 });
    expect(await sweep()).toEqual([]);
    const retained = await withPluginRuntimeGatewayRequestScope(
      { context, resolveGatewayContext, isWebchatConnect: () => false },
      () =>
        captureOperatorToolGatewayContinuationContext({
          sessionKey: waiter.scope.sessionKey,
          agentId: "main",
        }),
    );
    try {
      await replaceSessionEntry(waiter.target, {
        ...waiter.entry,
        activeWriterRunId: blocker === "a newer writer" ? undefined : "parked-run",
        pendingFinalDelivery: undefined,
      });
      expect(await sweep()).toContain(waiter.scope.sessionKey);
      await replaceSessionEntry(ordinary.target, { ...ordinary.entry, updatedAt: 300 });
      expect(await sweep()).toEqual([waiter.scope.sessionKey]);
      expect(loadExactSessionEntry(waiter.target)?.entry.status).toBeUndefined();
    } finally {
      retained?.release();
    }
    await sweep();
    expect(loadExactSessionEntry(waiter.target)?.entry.lastRunError).toContain(
      "no registered continuation",
    );
  }),
);
