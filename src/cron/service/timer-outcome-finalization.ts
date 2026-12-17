import { setTimeout as delay } from "node:timers/promises";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../../state/openclaw-state-worker-store.js";
import { clearCronJobActive, isCronActiveJobMarkerCurrent } from "../active-jobs.js";
import { resolveCronRunErrorReason } from "../run-error-reason.js";
import { getCronJobsStoreRevision, noteCronJobsStoreCommit } from "../store.js";
import { cronRunResultEvent } from "../store/run-result.js";
import type { CronJob } from "../types.js";
import { needsCronTimerMaintenance } from "./jobs-scheduling.js";
import { locked } from "./locked.js";
import { clearManualCronJobActive, maybeNotifyManualIsolatedSetupTimeout } from "./ops-shared.js";
import { wakeCronRunQueues } from "./run-queue-wake.js";
import {
  applyCronRuntimeRowsToState,
  publishDurableNextRunChanges,
} from "./runtime-publication.js";
import { recomputeUnownedCronSchedules } from "./schedule-maintenance.js";
import {
  cronFailureNotificationEventContext,
  emit,
  type CronServiceState,
  type DeferredCronNotifications,
} from "./state.js";
import {
  ensureLoaded,
  noteLoadedCronStoreCommit,
  runPostPersistCronNotifications,
} from "./store.js";
import type { TimedCronRunOutcome } from "./timer-execution-timeout.js";
import { rescheduleDeferredNotices } from "./wake.js";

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
      if (classifyGatewayStorageFailure(error) === undefined || !canRetry()) {
        throw error;
      }
      await delay(250);
    }
  }
}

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
  const lifecycleGeneration = state.lifecycleGeneration;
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
          cronConfig: state.deps.resolveCronConfig?.() ?? state.deps.cronConfig,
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
              onceDisarmBlocked: activeJobMarker?.onceNonTimingEdit?.completion === "blocked",
              executionPending: executionSettlement !== undefined,
              errorReason: resolveCronRunErrorReason(
                cronRunResultEvent(completed.job, completed).error,
                completed.provider,
                completed.errorClassification,
              ),
              activeJobMarker: activeJobMarker && {
                jobRemoved: activeJobMarker.jobRemoved,
                scheduleMutated:
                  activeJobMarker.onceNonTimingEdit?.retryReplacement && completed.status !== "ok"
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
      const heldRepairs = new Map<string, string | undefined>();
      for (const outcome of outcomes) {
        if (outcome.executionSettlement) {
          heldRepairs.set(outcome.jobId, undefined);
        }
      }
      if (heldRepairs.size > 0) {
        result.notifications = result.notifications.filter((notification) => {
          if (notification.kind === "failure-alert" && heldRepairs.has(notification.job.id)) {
            notification.skipRepairAfterPost = true;
          }
          if (notification.kind !== "failure-repair" || !heldRepairs.has(notification.job.id)) {
            return true;
          }
          heldRepairs.set(notification.job.id, notification.job.state.lastFailureNotificationId);
          return false;
        });
      }
      const receiptSettlements = heldRepairs.size
        ? new Map<string, Promise<boolean | undefined>>()
        : undefined;
      for (const [index, outcome] of outcomes.entries()) {
        if (
          result.upsertedJobs.some(
            (job) =>
              job.state.restartResume?.phase === "pending" &&
              job.state.restartResume.receiptId === outcome.runReceipt?.receiptId,
          )
        ) {
          continue;
        }
        if (!outcome.executionSettlement || !outcome.runReceipt) {
          continue;
        }
        const initiallyTerminal = result.upsertedJobs.some(
          (job) =>
            job.id === outcome.jobId &&
            job.schedule.kind === "at" &&
            !job.enabled &&
            job.state.nextRunAtMs === undefined,
        );
        const settlement = trackAsyncWork(async () => {
          const [settled] = await Promise.allSettled([outcome.executionSettlement]);
          const hadPotentialSideEffects =
            outcome.hadPotentialSideEffects === true ||
            (settled.status === "fulfilled" && settled.value?.hadPotentialSideEffects === true);
          const notifications = await retryContendedFinalization(
            () =>
              locked(state, async () => {
                const settlementRevision = getCronJobsStoreRevision(storeKey);
                const receiptInput = {
                  ...input,
                  snapshot: {
                    ...input.snapshot,
                    receiptOnly: true,
                    nowMs: state.deps.nowMs(),
                    deferredRepairNotificationId: heldRepairs.get(outcome.jobId),
                    cronConfig: state.deps.resolveCronConfig?.() ?? state.deps.cronConfig,
                    reconcileSideEffects:
                      outcome.hadPotentialSideEffects !== true && hadPotentialSideEffects,
                    outcomes: [
                      {
                        ...input.snapshot.outcomes[index]!,
                        executionPending: false,
                        hadPotentialSideEffects,
                        terminalOneShot: initiallyTerminal,
                      },
                    ],
                  },
                };
                const { outcome: settledResult } = await executeOpenClawStateWorker(context, {
                  type: "cron.finalizeRuns",
                  input: receiptInput,
                });
                const current =
                  state.handedOver === true ||
                  (!state.stopped && state.lifecycleGeneration === lifecycleGeneration);
                if (current && settledResult.changed) {
                  applyCronRuntimeRowsToState(state, settledResult.upsertedJobs, [], {
                    publish: false,
                  });
                  noteLoadedCronStoreCommit(state, settlementRevision);
                  publishDurableNextRunChanges({ state, storeJobs: state.store?.jobs ?? [] });
                }
                return current ? settledResult.notifications : [];
              }),
            canRetry,
          );
          wakeCronRunQueues(state);
          void runPostPersistCronNotifications(state, notifications).catch((error: unknown) => {
            state.deps.log.warn(
              { jobId: outcome.jobId, err: String(error) },
              "cron: post-run notification failed",
            );
          });
          return hadPotentialSideEffects;
        }).catch((error: unknown) => {
          state.deps.log.warn(
            { jobId: outcome.jobId, err: String(error) },
            "cron: execution receipt settlement failed",
          );
          return undefined;
        });
        receiptSettlements?.set(outcome.jobId, settlement);
        opts?.onReceiptSettlement?.(settlement.then(() => undefined));
      }
      if (receiptSettlements) {
        const notifications: DeferredCronNotifications = result.notifications;
        for (const notification of notifications) {
          if (notification.kind === "failure-alert") {
            notification.receiptSettlement = receiptSettlements.get(notification.job.id);
          }
        }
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
        const toMs = plan.nextOccurrenceAtMs ?? plan.job.state.nextRunAtMs;
        const previous = outcome.job.state.nextRunAtMs;
        let from: CronJob | ReadonlySet<string> | undefined =
          outcome.activeJobMarker?.deferredNoticeIds;
        if (outcome.request?.preserveCadence) {
          const recovered = outcome.status === "ok" && previous !== undefined;
          from = recovered && toMs !== undefined && toMs < previous ? outcome.job : undefined;
        }
        if (
          toMs !== undefined &&
          from !== undefined &&
          !outcome.activeJobMarker?.scheduleMutated &&
          !outcome.activeJobMarker?.onceNonTimingEdit?.retryReplacement
        ) {
          try {
            await rescheduleDeferredNotices(state, plan.job, from, toMs);
          } catch (error) {
            state.deps.log.warn(
              { jobId: plan.job.id, err: String(error) },
              "cron: deferred notices could not follow the next check",
            );
          }
        }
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
        noteCronJobsStoreCommit(storeKey);
        return !committedSuccessfully && canRetry();
      },
    );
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
    for (const outcome of outcomes) {
      if (outcome.request) {
        clearManualCronJobActive(state, outcome.jobId, outcome.activeJobMarker);
      } else {
        clearCronJobActive(outcome.jobId, outcome.activeJobMarker);
      }
    }
  }
}
