import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { callGateway } from "../../../gateway/call.js";
import { isStateDatabaseAdmissionClosedError } from "../../../infra/sqlite-error-diagnostics.js";
import {
  getGatewayRestartDrainSignal,
  isGatewayRestartDrainError,
  runWithGatewayDetachedWorkAdmission,
} from "../../../process/gateway-work-admission.js";
import { runInDetachedAsyncContext } from "../../../shared/detached-async-context.js";
import {
  reconcileRetiredSubagentCancellation,
  settleSubagentCompletionInHistory,
} from "../completion/subagent-completion-admission.store.js";
import { isDeliverySuspended } from "./subagent-delivery-state.js";
import type { createSubagentRegistryCompletionRuntime } from "./subagent-registry-completion-runtime.js";
import { PROVISIONAL_KILL_RECONCILIATION_MS } from "./subagent-registry-helpers.js";
import type { SubagentLifecycleController } from "./subagent-registry-lifecycle.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { restoreUncertainSubagentWrites } from "./subagent-registry-persistence.js";
import { noticeStalledSubagentRuns } from "./subagent-registry-stall-notice.js";
import { createSubagentSweepContext } from "./subagent-registry-sweep-cleanup.js";
import {
  reconcileDurableSubagentKillIntent,
  reconcileProvisionalSubagentKill,
} from "./subagent-registry-sweep-kill.js";
import { orderSubagentSweepEntries } from "./subagent-registry-sweep-order.js";
import {
  settleRestartInterruptedSubagentRun,
  settleUnreachableYieldedSubagentRun,
} from "./subagent-registry-sweep-settle.js";
import type {
  ContextEngineSubagentEndedParams,
  SubagentRunRecord,
} from "./subagent-registry.types.js";
import { isSameSubagentRunOwner } from "./subagent-run-generation.js";
import { hasSubagentRunEnded, isYieldedSubagentRun } from "./subagent-run-liveness.js";
export { retireSupersededSubagentRun } from "./subagent-registry-sweeper-retire.js";

type CompletionRuntime = ReturnType<typeof createSubagentRegistryCompletionRuntime>;

export function createSubagentRegistrySweeper(params: {
  runs: Map<string, SubagentRunRecord>;
  isTerminalTailActive: SubagentLifecycleController["isTerminalTailActive"];
  captureChildCleanupSource: SubagentLifecycleController["captureChildCleanupSource"];
  countPendingDescendantRuns: SubagentLifecycleController["options"]["countPendingDescendantRuns"];
  clearPendingLifecycleError: (runId: string) => void;
  sweepPendingLifecycle: (now: number) => void;
  completeSubagentRunWithRecovery: CompletionRuntime["completeSubagentRunWithRecovery"];
  startSubagentAnnounceCleanupFlow: SubagentLifecycleController["startSubagentAnnounceCleanupFlow"];
  resumeRequesterSettleWake: SubagentLifecycleController["resumeRequesterSettleWake"];
  resumePendingRequesterSettlements: SubagentLifecycleController["resumePendingRequesterSettlements"];
  callGateway: typeof callGateway;
  cleanupCollectorLaunchResources: (entry: SubagentRunRecord) => Promise<boolean>;
  runContextEngineSubagentEnded: (params: ContextEngineSubagentEndedParams) => Promise<void>;
  notifyContextEngineSubagentEnded: (params: ContextEngineSubagentEndedParams) => Promise<void>;
  retireSupersededRun: (runId: string, entry: SubagentRunRecord) => Promise<void>;
  retireObligations: (entry: SubagentRunRecord) => Promise<void>;
  detachRequester: (entry: SubagentRunRecord) => Promise<void>;
  deliverLateExecCompletion?: (entry: SubagentRunRecord) => Promise<void>;
  getRunsForChildSession: (
    childSessionKey: string,
    childAgentId?: string,
  ) => Iterable<SubagentRunRecord>;
  getRunsForCollectorGroup: (
    requesterSessionKey: string,
    groupId: string,
    requesterAgentId?: string,
  ) => Iterable<[string, SubagentRunRecord]>;
  info: (message: string) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}) {
  const { runs } = params;
  let intervalStarted = false;
  let scheduled: { timer: NodeJS.Timeout; at: number } | undefined;
  let sweepInProgress = false;
  let rerunRequested = false;
  let readbackPending = false;
  let readbackWork: Promise<number | undefined> | undefined;
  const pendingWork = new Set<Promise<unknown>>();

  function trackWork<T>(run: () => Promise<T>): Promise<T> {
    const pending = run();
    pendingWork.add(pending);
    const settled = () => pendingWork.delete(pending);
    void pending.then(settled, settled);
    return pending;
  }

  function start() {
    if (!intervalStarted) {
      intervalStarted = true;
      schedule({ delayMs: 60_000 });
    }
  }

  function stop() {
    intervalStarted = false;
    clearTimeout(scheduled?.timer);
    scheduled = undefined;
    rerunRequested = false;
    readbackPending = false;
  }

  function stopIfIdle() {
    const pendingRequesterSettlements = params.resumePendingRequesterSettlements();
    if (runs.size === 0 && !pendingRequesterSettlements && !readbackPending && !readbackWork) {
      stop();
    }
  }

  function schedule(options?: { delayMs?: number }) {
    const delayMs = Math.max(0, options?.delayMs ?? 5_000);
    const nextAt = Date.now() + delayMs;
    if (scheduled && scheduled.at <= nextAt) {
      return;
    }
    clearTimeout(scheduled?.timer);
    const timer = runInDetachedAsyncContext(() =>
      setTimeout(() => {
        scheduled = undefined;
        void trackWork(runTick);
      }, delayMs),
    );
    timer.unref();
    scheduled = { timer, at: nextAt };
  }

  async function runTick() {
    if (sweepInProgress) {
      rerunRequested = true;
      return;
    }
    try {
      await runWithGatewayDetachedWorkAdmission(() => sweepOnce(), "subagents:sweeper");
    } catch (error) {
      if (isGatewayRestartDrainError(error)) {
        // Expected during every planned restart; the next Gateway resumes the sweep.
        return params.info("subagent run sweep skipped: gateway is draining for restart");
      }
      params.warn(
        `subagent run sweep failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (rerunRequested) {
      rerunRequested = false;
      schedule({ delayMs: 0 });
    } else if (intervalStarted) {
      schedule({ delayMs: 60_000 });
    }
  }

  function runCleanupTail(runId: string, label: string, run: () => Promise<unknown>) {
    void trackWork(() =>
      runWithGatewayDetachedWorkAdmission(run, "subagents:sweeper-cleanup").catch(
        (error: unknown) => params.warn(`subagent sweep ${label} failed`, { runId, error }),
      ),
    );
  }

  function startReadback() {
    if (readbackWork) {
      return;
    }
    readbackPending = true;
    const drainSignal = getGatewayRestartDrainSignal();
    const failed = (error: unknown) => {
      readbackWork = undefined;
      if (isGatewayRestartDrainError(error)) {
        readbackPending = false;
        return;
      }
      params.warn("subagent registry readback is pending", { error });
      if (readbackPending && !drainSignal.aborted) {
        schedule();
      }
    };
    try {
      let readbackFailure: { error: unknown } | undefined;
      const pending = restoreUncertainSubagentWrites(runs, (readback) =>
        runWithGatewayDetachedWorkAdmission(async () => {
          try {
            return await readback();
          } catch (error) {
            readbackFailure = { error };
            return 0;
          }
        }, "subagents:registry-readback"),
      );
      if (!pending) {
        readbackPending = false;
        return;
      }
      const work = trackWork(() => pending);
      readbackWork = work;
      void work.then((restored) => {
        if (readbackFailure) {
          failed(readbackFailure.error);
          return;
        }
        readbackWork = undefined;
        const resume = readbackPending;
        readbackPending = false;
        if (resume && !drainSignal.aborted) {
          if (restored !== undefined) {
            schedule({ delayMs: 0 });
          } else {
            stopIfIdle();
          }
        }
      }, failed);
    } catch (error) {
      failed(error);
    }
  }

  async function sweepOnce() {
    if (sweepInProgress) {
      return;
    }
    sweepInProgress = true;
    const drainSignal = getGatewayRestartDrainSignal();
    try {
      startReadback();
      const now = Date.now();
      const runEntries = orderSubagentSweepEntries(runs, now);
      if (runEntries.length === 0) {
        params.sweepPendingLifecycle(now);
        stopIfIdle();
        return;
      }
      const readScope = createSubagentSweepContext(
        runs,
        { ...params, runCleanupTail },
        now,
        drainSignal,
      );
      readScope.prepareCleanup(runEntries);
      let yieldAt = performance.now() + 4;
      let visited = 0;
      for (const [runId, snapshot] of runEntries) {
        if (++visited % 128 === 0 && performance.now() >= yieldAt) {
          await yieldToEventLoop();
          yieldAt = performance.now() + 4;
        }
        if (drainSignal.aborted) {
          return;
        }
        readScope.assertCurrent();
        try {
          const selected = runs.get(runId);
          if (!selected || !isSameSubagentRunOwner(selected, snapshot)) {
            continue;
          }
          readScope.assertRunCurrent(selected);
          if (
            selected.killReconciliation &&
            (await reconcileRetiredSubagentCancellation(selected, now)) === false
          ) {
            continue;
          }
          const reconciled = runs.get(runId);
          if (!reconciled || !isSameSubagentRunOwner(reconciled, selected)) {
            continue;
          }
          const entry = reconciled;
          const correction = entry.lateExecCompletion;
          if (correction && !correction.settled && params.deliverLateExecCompletion) {
            const deliver = params.deliverLateExecCompletion;
            runCleanupTail(runId, "late completion", () => deliver(entry));
          }
          const executionRetired = subagentRuns.isCompletionAuthorityRetired(entry);
          if (
            isYieldedSubagentRun(entry) &&
            (await settleUnreachableYieldedSubagentRun({
              runId,
              entry,
              readScope,
              complete: params.completeSubagentRunWithRecovery,
              detachRequester: params.detachRequester,
            }))
          ) {
            continue;
          }
          if (isDeliverySuspended(entry)) {
            if ((await settleSubagentCompletionInHistory({ subagent: entry })) === true) {
              params.startSubagentAnnounceCleanupFlow(runs.get(runId) ?? entry);
            }
            continue;
          }
          if (!executionRetired && entry.killIntent) {
            await reconcileDurableSubagentKillIntent({
              ...params,
              runId,
              entry,
            });
            continue;
          }
          if (!executionRetired && entry.requesterTurnYielded && !entry.requesterSettleWake) {
            params.resumeRequesterSettleWake(runId, entry);
          }
          if (
            !executionRetired &&
            entry.requesterSettleWake &&
            (!entry.killReconciliation || entry.requesterSettleWake.requesterYieldBatch) &&
            entry.execution.status !== "running" &&
            hasSubagentRunEnded(entry)
          ) {
            params.resumeRequesterSettleWake(runId, entry);
            continue;
          }
          if (!executionRetired && entry.killReconciliation) {
            if (entry.killReconciliation.killedAt + PROVISIONAL_KILL_RECONCILIATION_MS <= now) {
              await reconcileProvisionalSubagentKill({
                ...params,
                runId,
                entry,
                now,
              });
            }
            continue;
          }
          if (typeof entry.execution.endedAt !== "number") {
            await settleRestartInterruptedSubagentRun({
              runId,
              entry,
              readScope,
              complete: params.completeSubagentRunWithRecovery,
            });
            continue;
          }

          await readScope.sweepRun(runId, entry);
        } catch (error) {
          if (isGatewayRestartDrainError(error)) {
            throw error;
          }
          readScope.assertCurrent();
          params.warn("subagent sweep skipped a run; retrying next sweep", { runId, error });
        }
      }
      await noticeStalledSubagentRuns({
        runs: runs.values(),
        now,
        runDetached: runCleanupTail,
        warn: params.warn,
      });
      if (!(await readScope.sweepCollectorGroups())) {
        return;
      }
      params.sweepPendingLifecycle(now);

      stopIfIdle();
    } catch (error) {
      if (!isStateDatabaseAdmissionClosedError(error)) {
        throw error;
      }
      params.warn("subagent sweep deferred while the state database retires", { error });
    } finally {
      sweepInProgress = false;
    }
  }

  return {
    start,
    stop,
    stopIfIdle,
    schedule,
    sweepOnce: () => trackWork(sweepOnce),
    runTick: () => trackWork(runTick),
    async reset() {
      stop();
      while (pendingWork.size > 0) {
        await Promise.allSettled(pendingWork);
      }
    },
  };
}
