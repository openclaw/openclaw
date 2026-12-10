import { setTimeout as delay } from "node:timers/promises";
import { isAbortError } from "../../infra/abort-signal.js";
import { isSqliteDiskFullError, isSqliteLockError } from "../../infra/sqlite-error-diagnostics.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-error.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../../state/openclaw-state-worker-store.js";
import { clearCronJobActive, isCronActiveJobMarkerCurrent } from "../active-jobs.js";
import { resolveCronRunErrorReason } from "../run-error-reason.js";
import { getCronJobsStoreRevision, noteCronJobsStoreCommit } from "../store.js";
import { cronRunResultEvent } from "../store/run-result.js";
import { needsCronTimerMaintenance } from "./jobs-scheduling.js";
import { locked } from "./locked.js";
import { clearManualCronJobActive, maybeNotifyManualIsolatedSetupTimeout } from "./ops-shared.js";
import { wakeCronRunQueues } from "./run-queue-wake.js";
import {
  applyCronRuntimeRowsToState,
  publishDurableNextRunChanges,
} from "./runtime-publication.js";
import { recomputeUnownedCronSchedules } from "./schedule-maintenance.js";
import { cronFailureNotificationEventContext, emit, type CronServiceState } from "./state.js";
import {
  ensureLoaded,
  noteLoadedCronStoreCommit,
  runPostPersistCronNotifications,
} from "./store.js";
import type { TimedCronRunOutcome } from "./timer-execution-timeout.js";

type CompletedCronRunOutcomeFinalizationOptions = {
  discardWhenStopped?: boolean;
  onReceiptSettlement?: (settlement: Promise<void>) => void;
};

const FINALIZATION_RETRY_INITIAL_DELAY_MS = 250;
const FINALIZATION_RETRY_MAX_DELAY_MS = 30_000;

function isRetryableCronFinalizationError(error: unknown, receiptFenced: boolean): boolean {
  const uncertain = hasSqliteWorkerOutcomeUnknown(error);
  return (
    (!uncertain && isSqliteLockError(error)) ||
    (isSqliteDiskFullError(error) && (receiptFenced || !uncertain))
  );
}

async function waitForFinalizationRetry(
  state: CronServiceState,
  retryMs: number,
  canRetry: () => boolean,
): Promise<boolean> {
  const signal = state.schedulerScope.signal;
  if (!signal.aborted) {
    try {
      await delay(retryMs, undefined, { signal, ref: false });
      return canRetry();
    } catch (error) {
      if (!isAbortError(error)) {
        throw error;
      }
      if (!canRetry()) {
        return false;
      }
    }
  }
  await delay(retryMs, undefined, { ref: false });
  return canRetry();
}

async function retryContendedFinalization<T>(
  state: CronServiceState,
  write: () => Promise<T>,
  canRetry: () => boolean,
  opts: {
    receiptFenced: boolean;
    onRetry?: (error: unknown) => void;
  },
): Promise<T> {
  let retryMs = FINALIZATION_RETRY_INITIAL_DELAY_MS;
  for (;;) {
    try {
      return await write();
    } catch (error) {
      if (!isRetryableCronFinalizationError(error, opts.receiptFenced) || !canRetry()) {
        throw error;
      }
      opts.onRetry?.(error);
      if (!(await waitForFinalizationRetry(state, retryMs, canRetry))) {
        throw error;
      }
      retryMs = Math.min(retryMs * 2, FINALIZATION_RETRY_MAX_DELAY_MS);
    }
  }
}

/** Sends terminal facts to the worker; the host only publishes committed results. */
export async function finalizeCompletedCronRunOutcomes(
  state: CronServiceState,
  outcomes: readonly TimedCronRunOutcome[],
  opts?: CompletedCronRunOutcomeFinalizationOptions,
): Promise<TimedCronRunOutcome[]> {
  if (!outcomes.length) {
    return [];
  }
  const context =
    outcomes.find((outcome) => outcome.runReceiptContext)?.runReceiptContext ??
    captureOpenClawStateWorkerContext();
  const storeKey = state.deps.storeKey;
  const canPublish = (outcome: TimedCronRunOutcome) =>
    !(state.stopped && !state.handedOver && opts?.discardWhenStopped) &&
    isCronActiveJobMarkerCurrent(outcome.activeJobMarker);
  const finalized: TimedCronRunOutcome[] = [];
  const allReceiptFenced = outcomes.every((outcome) => outcome.runReceipt !== undefined);
  let committedSuccessfully = false;
  let sawUncertainFailure = false;
  let loggedDiskFullDelay = false;
  const canRetry = () => !state.stopped || state.handedOver === true;
  try {
    const commit = async () => {
      if (!state.store) {
        await ensureLoaded(state);
      }
      const observedRevision = getCronJobsStoreRevision(storeKey);
      const input = {
        storeKey,
        snapshot: {
          nowMs: state.deps.nowMs(),
          defaultAgentId: state.deps.resolveDefaultAgentId?.() ?? state.deps.defaultAgentId,
          cronConfig: state.deps.cronConfig,
          hostExecutionDisabled: state.deps.hostExecutionDisabled,
          userTimezone: state.deps.resolveUserTimezone?.(),
          outcomes: outcomes.map(
            ({
              activeJobMarker,
              runReceiptContext: _context,
              executionSettlement,
              request,
              ...completed
            }) => ({
              ...completed,
              executionPending: executionSettlement !== undefined,
              errorReason: resolveCronRunErrorReason(
                cronRunResultEvent(completed.job, completed).error,
                completed.provider,
                completed.errorClassification,
              ),
              activeJobMarker: activeJobMarker && {
                jobRemoved: activeJobMarker.jobRemoved,
                scheduleMutated: activeJobMarker.scheduleMutated,
                triggerMutated: activeJobMarker.triggerMutated,
              },
              request: request && {
                preserveCadence: request.preserveCadence,
                onExitWatcherCompletion: request.onExitWatcherCompletion,
                scheduleOwnershipAtMs: request.scheduleOwnershipAtMs,
                runId: request.runId,
              },
            }),
          ),
        },
      };
      const { outcome: result } = await executeOpenClawStateWorker(context, {
        type: "cron.finalizeRuns",
        input,
      });
      committedSuccessfully = true;
      for (const [index, outcome] of outcomes.entries()) {
        if (!outcome.executionSettlement || !outcome.runReceipt) {
          continue;
        }
        const settlement = trackAsyncWork(async () => {
          await Promise.allSettled([outcome.executionSettlement]);
          const receiptInput = {
            ...input,
            snapshot: {
              ...input.snapshot,
              receiptOnly: true,
              outcomes: [{ ...input.snapshot.outcomes[index]!, executionPending: false }],
            },
          };
          await retryContendedFinalization(
            state,
            () =>
              executeOpenClawStateWorker(context, {
                type: "cron.finalizeRuns",
                input: receiptInput,
              }),
            canRetry,
            { receiptFenced: true },
          );
          wakeCronRunQueues(state);
        }).catch((error: unknown) => {
          state.deps.log.warn(
            { jobId: outcome.jobId, err: String(error) },
            "cron: execution receipt settlement failed",
          );
        });
        opts?.onReceiptSettlement?.(settlement);
      }
      applyCronRuntimeRowsToState(
        state,
        result.upsertedJobs,
        result.removedJobs.map((job) => job.id),
        { publish: false },
      );
      if (result.changed) {
        noteLoadedCronStoreCommit(state, observedRevision);
      }
      if (sawUncertainFailure) {
        const appliedJobIds = new Set([
          ...result.upsertedJobs.map((job) => job.id),
          ...result.removedJobs.map((job) => job.id),
        ]);
        if (outcomes.some((outcome) => !appliedJobIds.has(outcome.jobId))) {
          const previousNextRunAtMsByJobId = state.durableNextRunAtMsByJobId;
          noteCronJobsStoreCommit(storeKey);
          try {
            await ensureLoaded(state);
            state.durableNextRunAtMsByJobId = previousNextRunAtMsByJobId;
          } catch (error) {
            state.deps.log.warn(
              { err: String(error) },
              "cron: failed to refresh store after reconciling uncertain finalization",
            );
          }
          wakeCronRunQueues(state);
        }
      }
      for (const entry of result.logs) {
        state.deps.log[entry.level](entry.fields, entry.message);
      }
      for (const job of result.upsertedJobs) {
        if (job.state.admissionDeferred) {
          emit(state, {
            jobId: job.id,
            action: "scheduled",
            job,
            nextRunAtMs: job.state.nextRunAtMs,
          });
        }
      }
      for (const plan of result.eventPlans) {
        const outcome = outcomes[plan.outcomeIndex]!;
        if (!canPublish(outcome)) {
          continue;
        }
        finalized.push(outcome);
        const quietTrigger = outcome.status === "ok" && outcome.triggerEval?.fired === false;
        if (!quietTrigger || outcome.request?.runId) {
          let eventContext = cronFailureNotificationEventContext(outcome.failureNotificationDetail);
          if (quietTrigger) {
            eventContext = { ...eventContext, quietTrigger: true };
          }
          if (outcome.admissionDeferredReason) {
            eventContext = {
              ...eventContext,
              admissionDeferredReason: outcome.admissionDeferredReason,
            };
          }
          // The terminal event publishes this wake time; only a different resident
          // schedule (or a quiet evaluation without an event) still needs publication.
          state.durableNextRunAtMsByJobId.set(plan.job.id, plan.job.state.nextRunAtMs);
          emit(
            state,
            cronRunResultEvent(plan.job, outcome),
            outcome.executionStarted === false
              ? { ...eventContext, runNotStarted: true }
              : eventContext,
          );
          if (outcome.request?.terminalTracker) {
            outcome.request.terminalTracker.emitted = true;
          }
        }
        if (outcome.request) {
          maybeNotifyManualIsolatedSetupTimeout(state, {
            jobId: outcome.jobId,
            job: outcome.request.executionJob,
            isolatedAgentSetupTimeout: outcome.isolatedAgentSetupTimeout,
          });
        }
      }
      for (const job of result.removedJobs) {
        if (finalized.some((outcome) => outcome.jobId === job.id)) {
          emit(state, { jobId: job.id, action: "removed", job });
        }
      }
      publishDurableNextRunChanges({ state, storeJobs: state.store?.jobs ?? [] });
      return result;
    };
    const committed = await retryContendedFinalization(
      state,
      () => locked(state, commit),
      () => !committedSuccessfully && canRetry(),
      {
        receiptFenced: allReceiptFenced,
        onRetry: (error) => {
          if (hasSqliteWorkerOutcomeUnknown(error)) {
            sawUncertainFailure = true;
          }
          if (!loggedDiskFullDelay && isSqliteDiskFullError(error)) {
            loggedDiskFullDelay = true;
            state.deps.log.warn(
              { jobIds: outcomes.map((outcome) => outcome.jobId), err: String(error) },
              "cron: run finalization delayed by storage exhaustion; retrying until storage recovers",
            );
          }
        },
      },
    );
    // Notification failures cannot hold the writer or undo terminal accounting.
    void runPostPersistCronNotifications(state, committed.notifications).catch((error: unknown) => {
      state.deps.log.warn({ err: String(error) }, "cron: post-run notification failed");
    });
    if (finalized.length) {
      try {
        const request = finalized.find((outcome) => outcome.request);
        const nowMs = state.deps.nowMs();
        if (state.store?.jobs.some((job) => needsCronTimerMaintenance(job, nowMs))) {
          await locked(state, () =>
            recomputeUnownedCronSchedules(state, {
              nowMs,
              ...(request
                ? {
                    recomputeExpired: true,
                    ...(request.request?.preserveCadence
                      ? { preserveDisabledJobId: request.jobId }
                      : {}),
                  }
                : {}),
            }),
          );
        }
      } catch (error) {
        state.deps.log.warn(
          { err: String(error) },
          "cron: post-finalization schedule maintenance failed",
        );
      }
    }
    return finalized;
  } finally {
    if (!committedSuccessfully) {
      // A lost reply may hide a committed result. Refresh views without replaying the run.
      noteCronJobsStoreCommit(storeKey);
    }
    for (const outcome of outcomes) {
      if (outcome.request) {
        clearManualCronJobActive(state, outcome.jobId, outcome.activeJobMarker);
      } else {
        clearCronJobActive(outcome.jobId, outcome.activeJobMarker);
      }
    }
  }
}
