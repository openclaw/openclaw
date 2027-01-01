import { setTimeout as delay } from "node:timers/promises";
import { raceWithTimeout } from "@openclaw/retry";
import { waitForAbortSignal } from "../../infra/abort-signal.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../../state/openclaw-state-worker-store.js";
import { clearCronJobActive, isCronActiveJobMarkerCurrent } from "../active-jobs.js";
import { captureCronJobConfigRevision } from "../config-revision.js";
import { resolveCronRunErrorReason } from "../run-error-reason.js";
import { getCronJobsStoreRevision, noteCronJobsStoreCommit } from "../store.js";
import { cronRunResultEvent } from "../store/run-result.js";
import type { CronJob } from "../types.js";
import { CRON_TASK_RUN_SETTLEMENT_TRACKING_MAX_MS } from "./active-run-cancellation.js";
import { isDeferredCronAdmission } from "./admission-deferred.js";
import { decideFailureAlertTargets } from "./failure-alerts.js";
import { needsCronTimerMaintenance } from "./jobs-scheduling.js";
import { locked } from "./locked.js";
import { createRenewalNoticeMissHandler } from "./notification-dispatch.js";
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
import { settledRestartSessionId } from "./timer-job-runner.interruption.js";
import { authorCronRunCompletion } from "./timer-job-runner.js";
import { rescheduleDeferredNotices } from "./wake.js";

type CompletedCronRunOutcomeFinalizationOptions = {
  discardWhenStopped?: boolean;
  onReceiptSettlement?: (settlement: Promise<void>, terminal?: Promise<void>) => void;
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

function waitForExecutionSettlement(
  state: CronServiceState,
  jobId: string,
  executionSettlement: NonNullable<TimedCronRunOutcome["executionSettlement"]>,
): NonNullable<TimedCronRunOutcome["executionSettlement"]> {
  let expired = false;
  return raceWithTimeout(
    executionSettlement
      .catch(() => undefined)
      .then((settledResult) => {
        if (expired) {
          state.deps.log.info({ jobId }, "cron: execution settled after settlement grace");
        }
        return settledResult;
      }),
    CRON_TASK_RUN_SETTLEMENT_TRACKING_MAX_MS,
    () => {
      expired = true;
      return { hadPotentialSideEffects: true };
    },
    { ref: false },
  );
}

function firstSettlementEvidence(
  cleanup: NonNullable<TimedCronRunOutcome["executionSettlement"]>,
  effectReported: Promise<void> | undefined,
) {
  return effectReported
    ? Promise.race([cleanup, effectReported.then(() => "effect" as const)])
    : cleanup;
}

export async function finalizeCompletedCronRunOutcomes(
  state: CronServiceState,
  results: readonly TimedCronRunOutcome[],
  opts?: CompletedCronRunOutcomeFinalizationOptions,
): Promise<TimedCronRunOutcome[]> {
  if (!results.length) {
    return [];
  }
  const context =
    results.find((outcome) => outcome.runReceiptContext)?.runReceiptContext ??
    captureOpenClawStateWorkerContext();
  const canPublish = (outcome: TimedCronRunOutcome) =>
    !(state.stopped && !state.handedOver && opts?.discardWhenStopped) &&
    isCronActiveJobMarkerCurrent(outcome.activeJobMarker);
  const outcomes: TimedCronRunOutcome[] = [];
  for (const outcome of results) {
    const shutdown =
      outcome.job.payload.kind === "agentTurn" &&
      outcome.errorClassification?.kind === "aborted" &&
      !outcome.interruptedByRestart
        ? state.deps.scheduler.signal
        : undefined;
    if (
      !outcome.executionSettlement ||
      outcome.status !== "error" ||
      outcome.hadPotentialSideEffects ||
      shutdown?.aborted
    ) {
      outcomes.push(outcome);
      continue;
    }
    const { executionSettlement, effectReported, ...result } = outcome;
    if (outcome.request && outcome.isolatedAgentSetupTimeout && canPublish(outcome)) {
      maybeNotifyManualIsolatedSetupTimeout(state, {
        jobId: outcome.jobId,
        job: outcome.request.executionJob,
        isolatedAgentSetupTimeout: outcome.isolatedAgentSetupTimeout,
      });
    }
    let receipt: Promise<void> | undefined;
    const terminal = trackAsyncWork(async () => {
      const cleanup = waitForExecutionSettlement(state, outcome.jobId, executionSettlement);
      const decision = firstSettlementEvidence(cleanup, effectReported);
      const settled = shutdown
        ? await Promise.race([
            decision,
            waitForAbortSignal(shutdown, decision).then(() => "stopped" as const),
          ])
        : await decision;
      const notSent =
        typeof settled === "object" &&
        settled.deliveryNotStarted === true &&
        result.deliveryAttempted === undefined;
      await finalizeCompletedCronRunOutcomes(
        state,
        [
          {
            ...(notSent && result.deliveryState?.status === "unknown"
              ? authorCronRunCompletion(result.job, { ...result, deliveryState: undefined }, true)
              : result),
            runReceiptContext: result.runReceiptContext ?? context,
            ...(settled === "effect" || settled === "stopped"
              ? {
                  hadPotentialSideEffects: settled === "effect",
                  executionSettlement: cleanup,
                  ...(settled === "stopped" && { effectReported }),
                }
              : {
                  sessionId: settledRestartSessionId(result, settled),
                  usage: result.usage ?? settled?.usage,
                  hadPotentialSideEffects: settled?.hadPotentialSideEffects === true,
                }),
          },
        ],
        {
          ...opts,
          onReceiptSettlement: (pending) => {
            receipt = pending;
          },
        },
      );
      if (!receipt) {
        wakeCronRunQueues(state);
      }
    }).catch((error: unknown) => {
      state.deps.log.warn(
        { jobId: outcome.jobId, err: String(error) },
        "cron: execution settlement failed",
      );
    });
    opts?.onReceiptSettlement?.(
      terminal.then(() => receipt),
      terminal,
    );
  }
  if (!outcomes.length) {
    return [];
  }
  const receiptSettlements = outcomes.map(({ executionSettlement, jobId, runReceipt }) =>
    executionSettlement && runReceipt
      ? waitForExecutionSettlement(state, jobId, executionSettlement)
      : undefined,
  );
  const storeKey = state.deps.storeKey;
  const finalized: TimedCronRunOutcome[] = [];
  let committedSuccessfully = false;
  const canRetry = () => !state.stopped || state.handedOver === true;
  try {
    const commit = async () => {
      if (!state.store) {
        await ensureLoaded(state);
      }
      const observedRevision = getCronJobsStoreRevision(storeKey);
      const defaultAgentId = state.deps.resolveDefaultAgentId?.() ?? state.deps.defaultAgentId;
      const input = {
        storeKey,
        snapshot: {
          nowMs: state.deps.nowMs(),
          defaultAgentId,
          cronConfig: state.deps.cronConfig,
          userTimezone: state.deps.resolveUserTimezone?.(),
          failureAlertTargetMatches: decideFailureAlertTargets(
            { cronConfig: state.deps.cronConfig, defaultAgentId },
            outcomes.flatMap((outcome) => {
              if (isDeferredCronAdmission(outcome.job, outcome)) {
                return [];
              }
              const current = state.store?.jobs.find((job) => job.id === outcome.jobId);
              return current && current !== outcome.job ? [outcome.job, current] : [outcome.job];
            }),
          ),
          outcomes: outcomes.map(
            ({
              activeJobMarker,
              runReceiptContext: _context,
              executionSettlement,
              effectReported: _effectReported,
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
                oneShotMoved: activeJobMarker.oneShotMoved,
                triggerMutated: activeJobMarker.triggerMutated,
              },
              request: request && {
                preserveCadence: request.preserveCadence,
                onExitWatcherCompletion: request.onExitWatcherCompletion,
                scheduleOwnershipAtMs: request.scheduleOwnershipAtMs,
                releasedRetryAtMs: request.releasedRetryAtMs,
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
        if (
          result.upsertedJobs.some(
            (job) =>
              job.state.restartResume?.phase === "pending" &&
              job.state.restartResume.receiptId === outcome.runReceipt?.receiptId,
          )
        ) {
          continue;
        }
        const receiptSettlement = receiptSettlements[index];
        if (!receiptSettlement) {
          continue;
        }
        const settlement = trackAsyncWork(async () => {
          const cancelledJob =
            !outcome.hadPotentialSideEffects &&
            outcome.errorClassification?.kind === "aborted" &&
            !outcome.interruptedByRestart
              ? result.upsertedJobs.find((job) => job.id === outcome.jobId)
              : undefined;
          const revision = cancelledJob && captureCronJobConfigRevision(cancelledJob);
          const finishReceipt = (
            executionPending: boolean,
            usage?: TimedCronRunOutcome["usage"],
            lateEffectForRevision?: string,
          ) =>
            retryContendedFinalization(
              () =>
                executeOpenClawStateWorker(context, {
                  type: "cron.finalizeRuns",
                  input: {
                    ...input,
                    snapshot: {
                      ...input.snapshot,
                      receiptOnly: true,
                      lateEffectForRevision,
                      outcomes: [
                        {
                          ...input.snapshot.outcomes[index]!,
                          executionPending,
                          usage: outcome.usage ? undefined : usage,
                        },
                      ],
                    },
                  },
                }),
              canRetry,
            );
          const settled = await firstSettlementEvidence(
            receiptSettlement,
            typeof revision === "string" ? outcome.effectReported : undefined,
          );
          const usage = settled === "effect" ? undefined : settled?.usage;
          if (
            typeof revision === "string" &&
            (settled === "effect" || settled?.hadPotentialSideEffects)
          ) {
            const stillRunning = settled === "effect";
            try {
              const notifications = await locked(state, async () => {
                const observed = getCronJobsStoreRevision(storeKey);
                const { outcome: late } = await finishReceipt(stillRunning, usage, revision);
                if (late.changed) {
                  applyCronRuntimeRowsToState(state, late.upsertedJobs, [], { publish: false });
                  noteLoadedCronStoreCommit(state, observed);
                }
                return late.notifications;
              });
              void runPostPersistCronNotifications(state, notifications);
            } finally {
              if (stillRunning) {
                const completed = await receiptSettlement;
                await finishReceipt(false, completed?.usage);
              }
            }
          } else {
            await finishReceipt(false, usage);
          }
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
        const jobDeleted = result.removedJobs.some((removed) => removed.id === plan.job.id);
        if (!quietTrigger || outcome.request?.runId) {
          let eventContext = cronFailureNotificationEventContext(outcome.failureNotificationDetail);
          if (jobDeleted) {
            eventContext = { ...eventContext, jobDeleted: true };
          }
          if (plan.renewalOutcomeId) {
            eventContext = {
              ...eventContext,
              onRenewalNoticeMissed: createRenewalNoticeMissHandler(
                state,
                plan.job,
                plan.renewalOutcomeId,
              ),
            };
          }
          if (quietTrigger) {
            eventContext = { ...eventContext, quietTrigger: true };
          }
          if (outcome.admissionDeferredReason) {
            eventContext = {
              ...eventContext,
              admissionDeferredReason: outcome.admissionDeferredReason,
            };
          }
          if (outcome.status === "ok" && !quietTrigger) {
            eventContext = {
              ...eventContext,
              completionNotification: {
                ...(outcome.hasFinalOutput !== undefined
                  ? { hasFinalOutput: outcome.hasFinalOutput }
                  : {}),
                ...(outcome.finalMessageToolSentTo !== undefined
                  ? { finalMessageToolSentTo: outcome.finalMessageToolSentTo }
                  : {}),
                ...(outcome.finalDeliveredRoutes?.length
                  ? { finalDeliveredRoutes: outcome.finalDeliveredRoutes }
                  : {}),
              },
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
