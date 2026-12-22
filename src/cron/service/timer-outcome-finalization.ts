import { setTimeout as delay } from "node:timers/promises";
import {
  classifyGatewayStorageFailure,
  isSqliteLockError,
} from "../../infra/sqlite-error-diagnostics.js";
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

async function retryContendedFinalization<T>(
  write: () => Promise<T>,
  canRetry: () => boolean,
): Promise<T> {
  for (;;) {
    try {
      return await write();
    } catch (error) {
      const storage = classifyGatewayStorageFailure(error);
      const retryable =
        isSqliteLockError(error) ||
        storage === "SQLITE_IOERR" ||
        storage === "SQLITE_FULL" ||
        storage === "session_actor_reconciliation";
      if (!retryable || !canRetry()) {
        throw error;
      }
      await delay(250);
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
  let committedSuccessfully = false;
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
              onceIntervalChangeId: activeJobMarker?.onceIntervalChangeId,
              onceDisarmBlocked:
                activeJobMarker?.onceNonTimingEdit === "retry-only" ||
                activeJobMarker?.onceNonTimingEdit === "replacement",
              executionPending: executionSettlement !== undefined,
              errorReason: resolveCronRunErrorReason(
                cronRunResultEvent(completed.job, completed).error,
                completed.provider,
                completed.errorClassification,
              ),
              activeJobMarker: activeJobMarker && {
                jobRemoved: activeJobMarker.jobRemoved,
                scheduleMutated:
                  activeJobMarker.onceNonTimingEdit === "replacement" && completed.status !== "ok"
                    ? (true as const)
                    : activeJobMarker.scheduleMutated,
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
            () =>
              executeOpenClawStateWorker(context, {
                type: "cron.finalizeRuns",
                input: receiptInput,
              }),
            canRetry,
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
      () => locked(state, commit),
      () => {
        // A lost reply may hide a committed result. Refresh views without replaying the run.
        noteCronJobsStoreCommit(storeKey);
        return !committedSuccessfully && canRetry();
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
