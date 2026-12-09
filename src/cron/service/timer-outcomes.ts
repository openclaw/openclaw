import { resolveCronTriggerMinIntervalMs } from "../../config/cron-limits.js";
import type { CronActiveJobMarker } from "../active-jobs.js";
import { resolveAdmittedCronCompletionStatus } from "../completion-status.js";
import { STARTUP_INTERRUPTED_ERROR } from "../execution-error-constants.js";
import { resolvePacedNextRunAtMs } from "../pacing.js";
import { isPluginCommandCronJob } from "../plugin-command-schedule.js";
import { normalizeCronRunDiagnostics, summarizeCronRunDiagnostics } from "../run-diagnostics.js";
import { cronSchedulingInputsEqual } from "../schedule-identity.js";
import type { CronRunFinalizationOutcome } from "../store/runtime-worker.types.js";
import type { CronJob, CronStoredJob, CronTriggerEvalOutcome } from "../types.js";
import { autoDisableCronJob } from "./auto-disable.js";
import {
  finalizeCronFailureNotifications,
  isSignInFailure,
  resolveFailureIncident,
  resolveFailureAlert,
} from "./failure-alerts.js";
import {
  computeJobNextRunAtMs,
  DEFAULT_ERROR_BACKOFF_SCHEDULE_MS,
  errorBackoffMs,
  isJobEnabled,
  isRecurringTimeSchedule,
  normalizeConsecutiveErrors,
  recordScheduleComputeError,
  resolveNextRunAtMsOrDisable,
  resolveCronRestartRetryAtMs,
} from "./jobs-scheduling.js";
import { cronNotificationJob, resolveCronNotificationQueueOwner } from "./notification-intents.js";
import {
  isCronOneShotContinuationJob,
  resolveManualOneShotOccurrenceAtMs,
} from "./one-shot-schedule.js";
import type { CronJobPolicyContext, DeferredCronNotifications } from "./state.js";
import { MIN_REFIRE_GAP_MS } from "./timer-constants.js";
import type { CronJobRunResult } from "./timer-execution-timeout.js";
import {
  applyTriggerEvaluationState,
  applyTriggerRunResult,
  resolveCronNextRunWithLowerBound,
  resolveDeliveryState,
  holdsFailureNotificationForRetry,
  resolveTransientCronRetryDecision,
} from "./timer-trigger.js";

type CronScheduleOwnership = "current" | "stale";
type CronTriggerOwnership = "current" | "stale";

/** Checks both the admitted schedule and edits that may have returned to its original value. */
function resolveCronRunScheduleOwnership(params: {
  admittedJob: CronJob;
  currentJob: CronJob;
  activeJobMarker?: Pick<CronActiveJobMarker, "scheduleMutated">;
}): CronScheduleOwnership {
  return typeof params.currentJob.state.runningScheduleChangeId === "string" ||
    params.activeJobMarker?.scheduleMutated === true ||
    !cronSchedulingInputsEqual(params.admittedJob, params.currentJob)
    ? "stale"
    : "current";
}

function resolveCronRunTriggerOwnership(params: {
  admittedJob: CronJob;
  currentJob: CronJob;
  activeJobMarker?: Pick<CronActiveJobMarker, "triggerMutated">;
}): CronTriggerOwnership {
  return params.activeJobMarker?.triggerMutated === true ||
    params.admittedJob.trigger?.script !== params.currentJob.trigger?.script
    ? "stale"
    : "current";
}

function assignNextRunAtMs(
  params: Parameters<typeof resolveNextRunAtMsOrDisable>[0],
): number | undefined {
  const nextRunAtMs = resolveNextRunAtMsOrDisable(params);
  params.job.state.nextRunAtMs = nextRunAtMs;
  return nextRunAtMs;
}

/** Applies run outcome state, delivery state, backoff/next-run scheduling, and delete-after-run policy. */
export function applyJobResult(
  state: CronJobPolicyContext,
  job: CronStoredJob,
  result: CronJobRunResult & Pick<CronRunFinalizationOutcome, "errorReason">,
  opts: {
    // Manual force runs update outcome state but are out-of-band for cadence.
    scheduleMode?: "advance" | "preserve";
    manualRunNow?: boolean;
    // An in-flight edit owns all future schedule and one-shot policy.
    scheduleOwnership?: CronScheduleOwnership;
    // Lane and admission waits must not transfer a pre-deadline manual run's ownership.
    scheduleOwnershipAtMs?: number;
    // Startup recovery restores historical notification facts separately.
    replay?: boolean;
    replaySchedule?: { nextRunAtMs?: number };
    /** Only runOnExit carries the completed watcher's terminal occurrence. */
    onExitWatcherCompletion?: boolean;
    deferredNotifications: DeferredCronNotifications;
  },
): boolean {
  const scheduleNextRun = (candidate: unknown) =>
    assignNextRunAtMs({
      state,
      job,
      candidate,
      deferredNotifications: opts.deferredNotifications,
    });
  const previousScheduleState = {
    enabled: job.enabled,
    nextRunAtMs: job.state.nextRunAtMs,
    pacedNextRunAtMs: job.state.pacedNextRunAtMs,
    forcePreservedNextRunAtMs: job.state.forcePreservedNextRunAtMs,
  };
  // Capture a borrowed occurrence before clearing its reservation marker. For a
  // paused retry, that marker is the only deadline: nextRunAtMs is absent.
  const oneShotOccurrenceAtMs =
    opts.scheduleMode === "preserve"
      ? resolveManualOneShotOccurrenceAtMs(job, opts.scheduleOwnershipAtMs ?? result.startedAt)
      : undefined;
  // A provider's stated rate-limit reset bounds every retry: running earlier only hits it again.
  const retryFloorMs = result.status === "error" ? (result.rateLimitResetAt ?? 0) : 0;
  const previousRunInterruptedByRestart = job.state.lastError === STARTUP_INTERRUPTED_ERROR;
  delete job.state.admissionDeferred;
  job.state.queuedAtMs = undefined;
  job.state.runningAtMs = undefined;
  job.state.runningReceiptId = undefined;
  // A recurring edit keeps its first slot even when the retired run records an error.
  if (result.status !== "error" || !isRecurringTimeSchedule(job.schedule)) {
    delete job.state.runningScheduleChangeId;
  }
  job.state.pacedNextRunAtMs = undefined;
  job.state.forcePreservedNextRunAtMs = undefined;
  job.state.lastRunAtMs = result.startedAt;
  job.state.lastRunStatus = result.status;
  job.state.lastStatus = result.status;
  job.state.lastDurationMs = Math.max(0, result.endedAt - result.startedAt);
  if (result.status === "ok" && result.result && result.result.outcome !== "no_change") {
    job.state.lastMeaningfulResult = { ...result.result, atMs: result.endedAt };
  }
  job.state.lastError = result.interruptedByRestart ? STARTUP_INTERRUPTED_ERROR : result.error;
  job.state.lastDiagnostics = normalizeCronRunDiagnostics(result.diagnostics);
  job.state.lastDiagnosticSummary = summarizeCronRunDiagnostics(job.state.lastDiagnostics);
  job.state.lastErrorReason =
    result.status === "error" && typeof result.error === "string" ? result.errorReason : undefined;
  if (result.status === "error") {
    state.deps.log.warn(
      {
        jobId: job.id,
        jobName: job.name,
        error: result.error,
        diagnosticsSummary: job.state.lastDiagnosticSummary,
      },
      "cron: job run returned error status",
    );
  }
  const deliveryState =
    result.deliveryState ??
    resolveDeliveryState({
      job,
      runStatus: result.status,
      delivery: result.delivery,
      delivered: result.delivered,
      deliveryAttempted: result.deliveryAttempted,
      error: result.deliveryError ?? result.error,
      deliverySuppressionReason: result.deliverySuppressionReason,
    });
  job.state.lastDelivered = deliveryState.delivered;
  job.state.lastDeliveryStatus = deliveryState.status;
  job.state.deliverySuppressionReason = deliveryState.deliverySuppressionReason;
  job.state.lastDeliveryError = deliveryState.error;
  const previousAlertNotDelivered =
    job.state.lastFailureNotificationDeliveryStatus === "not-delivered";
  job.state.lastFailureNotificationDelivered = undefined;
  job.state.lastFailureNotificationDeliveryStatus = "not-requested";
  job.state.lastFailureNotificationDeliveryError = undefined;
  job.updatedAtMs = result.endedAt;
  const completionStatus =
    result.completionStatus ??
    resolveAdmittedCronCompletionStatus(
      job,
      result.status,
      deliveryState.status,
      deliveryState.deliverySuppressionReason,
    );

  // Cancellations preserve the streak without counting as a job failure.
  // Skipped runs use a separate counter so skip alerts do not affect retries.
  const runFailed =
    result.status === "error" &&
    !result.interruptedByRestart &&
    result.errorClassification?.kind !== "aborted";
  const previousConsecutiveErrors = normalizeConsecutiveErrors(job.state.consecutiveErrors);
  const computeNaturalNext = (
    restartInterval: boolean,
    // The first scheduled slot at or after a provider's reset keeps cron expressions on-slot.
    fromMs = Math.max(result.endedAt, retryFloorMs - 1),
  ) => {
    try {
      return computeJobNextRunAtMs(job, fromMs, {
        preserveEveryAnchor: restartInterval,
      });
    } catch (err) {
      recordScheduleComputeError({
        state,
        job,
        err,
        deferredNotifications: opts.deferredNotifications,
      });
      return undefined;
    }
  };
  const alertConfig = resolveFailureAlert(state, job);
  if (result.status === "error") {
    if (runFailed) {
      job.state.consecutiveErrors = previousConsecutiveErrors + 1;
    }
    job.state.consecutiveSkipped = 0;
  } else if (result.status === "skipped") {
    job.state.consecutiveErrors = 0;
    job.state.consecutiveSkipped = (job.state.consecutiveSkipped ?? 0) + 1;
  } else {
    job.state.consecutiveErrors = 0;
    job.state.consecutiveSkipped = 0;
    if (completionStatus === "succeeded") {
      job.state.lastFailureAlertAtMs = undefined;
    }
  }

  // An operator force-run borrows a future at-schedule; it cannot consume,
  // disable, or retry that scheduled occurrence. On-exit watchers also use
  // force, but their terminal callback owns and must retire the watched job.
  const preserveOneShotSchedule = oneShotOccurrenceAtMs !== undefined;
  const ownsSchedule = opts.scheduleOwnership !== "stale";
  const isOneShotSchedule = job.schedule.kind === "at" || job.schedule.kind === "on-exit";
  const oneShotNextCheck =
    ownsSchedule &&
    !preserveOneShotSchedule &&
    !opts.replaySchedule &&
    isJobEnabled(job) &&
    isCronOneShotContinuationJob(job) &&
    result.status === "ok"
      ? result.nextCheck
      : undefined;
  let pausedForAuth = false;
  if (job.authFailurePause && ownsSchedule && isJobEnabled(job)) {
    if (
      runFailed &&
      isSignInFailure(result.errorReason) &&
      (!isOneShotSchedule || oneShotNextCheck !== undefined || preserveOneShotSchedule)
    ) {
      const previous =
        opts.manualRunNow && result.executionStarted !== false
          ? 0
          : normalizeConsecutiveErrors(job.state.consecutiveAuthErrors);
      const count = previous + 1;
      job.state.consecutiveAuthErrors = count;
      if (count >= (job.authFailurePause.after ?? 2)) {
        pausedForAuth = autoDisableCronJob({
          job,
          atMs: result.endedAt,
          consecutiveErrors: count,
          reason: "auth-failures",
          deferredNotifications: opts.replay ? undefined : opts.deferredNotifications,
        });
        if (pausedForAuth) {
          resolveFailureIncident(job);
          delete job.state.lastFailureNotificationId;
        }
      }
    } else if (runFailed || result.status === "ok") {
      delete job.state.consecutiveAuthErrors;
    }
  }
  const restartRetryAtMs = result.interruptedByRestart
    ? resolveCronRestartRetryAtMs(job, result.startedAt, result.endedAt)
    : undefined;
  // Authored completion includes intentional silence and the admitted best-effort policy.
  const shouldDelete =
    ownsSchedule &&
    isOneShotSchedule &&
    (job.schedule.kind !== "on-exit" ||
      opts.scheduleMode !== "preserve" ||
      opts.onExitWatcherCompletion === true) &&
    !preserveOneShotSchedule &&
    !oneShotNextCheck &&
    job.deleteAfterRun === true &&
    completionStatus === "succeeded";
  let terminalOneShot = false;
  // Set when a quick transient re-run is scheduled for a provider outage; finalize holds
  // the failure alert/repair until that retry ladder resolves.
  let pendingTransientRetry = false;
  const applyReplaySchedule = () => {
    const nextRunAtMs = job.state.autoDisabled ? undefined : opts.replaySchedule?.nextRunAtMs;
    job.state.nextRunAtMs = nextRunAtMs === undefined ? undefined : scheduleNextRun(nextRunAtMs);
  };
  const finish = () => {
    if (opts.replaySchedule && job.schedule.kind !== "at") {
      applyReplaySchedule();
    }
    if (shouldDelete || job.schedule.kind === "event") {
      job.state.nextRunAtMs = undefined;
    }
    if (
      ownsSchedule &&
      isJobEnabled(job) &&
      result.status === "error" &&
      previousScheduleState.pacedNextRunAtMs !== undefined
    ) {
      // A failed check has not consumed the paced occurrence; its backoff retry still owns it.
      job.state.pacedNextRunAtMs = job.state.nextRunAtMs;
    }
    // A parent pause is not a failure: its own notice below replaces the skipped-run alert.
    if (!result.parentUnavailable && !pausedForAuth) {
      finalizeCronFailureNotifications(state, {
        job,
        alertConfig,
        result,
        completionStatus,
        terminalOneShot,
        pendingTransientRetry,
        previousAlertNotDelivered,
        replay: opts.replay,
        deferredNotifications: opts.deferredNotifications,
      });
    }
    // The notice belongs to the pause, sent once while the job was still enabled.
    // A newer operator edit owns enablement, so a stale pause result changes nothing.
    if (result.parentUnavailable && ownsSchedule && previousScheduleState.enabled) {
      // The parent conversation is gone; pause until someone re-enables the job.
      job.enabled = false;
      job.state.nextRunAtMs = undefined;
      if (!opts.replay) {
        // The gone conversation cannot accept the notice; its owning agent gets it instead.
        const notice = cronNotificationJob(job);
        const { agentId, sessionKey } = resolveCronNotificationQueueOwner(notice, "auto-disabled");
        opts.deferredNotifications.push({
          kind: "auto-disabled",
          job:
            sessionKey === result.parentUnavailable.parentSessionKey
              ? {
                  ...notice,
                  owner: undefined,
                  sessionKey: undefined,
                  ...(agentId ? { agentId } : {}),
                }
              : notice,
          text: result.error ?? "Automation paused: its parent conversation is unavailable.",
        });
      }
    }
    if (ownsSchedule && job.schedule.kind === "at") {
      if (job.enabled && job.state.nextRunAtMs !== undefined) {
        delete job.state.oneShotEnded;
      } else if (
        previousScheduleState.enabled &&
        !preserveOneShotSchedule &&
        !job.enabled &&
        !job.state.autoDisabled &&
        !result.parentUnavailable
      ) {
        job.state.oneShotEnded = true;
      }
    }
    return shouldDelete;
  };

  if (pausedForAuth) {
    return finish();
  }
  if (!ownsSchedule) {
    // The completed invocation still owns its outcome, but the latest durable
    // operator edit owns enablement, cadence, pacing, and future retry policy.
    job.enabled = previousScheduleState.enabled;
    job.state.nextRunAtMs = previousScheduleState.nextRunAtMs;
    job.state.pacedNextRunAtMs = previousScheduleState.pacedNextRunAtMs;
    job.state.forcePreservedNextRunAtMs = previousScheduleState.forcePreservedNextRunAtMs;
  } else if (!shouldDelete) {
    if (
      result.status === "error" &&
      result.errorClassification?.kind === "permanent" &&
      (isPluginCommandCronJob(job) ||
        (job.operatorSource &&
          !(job.schedule.kind === "at" && result.errorClassification.retryOnEnable)))
    ) {
      // Keep permanent failures such as source refusal or uncertain cleanup stopped.
      job.enabled = false;
      job.state.nextRunAtMs = undefined;
      job.state.startupCatchupAtMs = undefined;
      terminalOneShot = isOneShotSchedule && runFailed;
    } else if (job.schedule.kind === "event") {
      // The transferred ingress receipt owns this occurrence. A timer retry
      // would lose its immutable event and could repeat an external side effect.
      job.state.nextRunAtMs = undefined;
    } else if (preserveOneShotSchedule) {
      job.state.nextRunAtMs = previousScheduleState.nextRunAtMs;
      job.state.pacedNextRunAtMs = previousScheduleState.pacedNextRunAtMs;
      job.state.forcePreservedNextRunAtMs = oneShotOccurrenceAtMs;
    } else if (opts.replaySchedule && job.schedule.kind === "at") {
      applyReplaySchedule();
      job.enabled = job.state.nextRunAtMs !== undefined;
    } else if (restartRetryAtMs !== undefined) {
      job.state.nextRunAtMs = restartRetryAtMs;
      job.state.startupCatchupAtMs = job.state.nextRunAtMs;
    } else if (oneShotNextCheck) {
      // The same definition, tool cap, and private source own the next occurrence;
      // only its runtime deadline changes. Existing cadence provenance survives restart.
      job.state.pacedNextRunAtMs = scheduleNextRun(
        result.endedAt + Math.max(MIN_REFIRE_GAP_MS, oneShotNextCheck.delayMs),
      );
    } else if (job.schedule.kind === "at" && isJobEnabled(job)) {
      if (result.status === "ok" || result.status === "skipped") {
        // One-shot done or skipped: disable to prevent tight-loop.
        job.enabled = false;
        job.state.nextRunAtMs = undefined;
      } else if (result.status === "error") {
        const retryDecision = resolveTransientCronRetryDecision({
          error: result.error,
          errorClassification: result.errorClassification,
          lastErrorReason: job.state.lastErrorReason,
          executionStarted: result.executionStarted,
          consecutiveErrors: job.state.consecutiveErrors,
        });
        if (retryDecision.retryable && retryDecision.backoffMs !== undefined) {
          const backoffAtMs = result.endedAt + retryDecision.backoffMs;
          if (scheduleNextRun(Math.max(backoffAtMs, retryFloorMs)) !== undefined) {
            // A long provider reset must not hide the failure while the job waits.
            pendingTransientRetry =
              retryFloorMs <= backoffAtMs &&
              holdsFailureNotificationForRetry(job, result, retryDecision.retryCategory);
            state.deps.log.info(
              {
                jobId: job.id,
                jobName: job.name,
                consecutiveErrors: retryDecision.consecutiveErrors,
                backoffMs: retryDecision.backoffMs,
                nextRunAtMs: job.state.nextRunAtMs,
                retryCategory: retryDecision.retryCategory,
              },
              "cron: scheduling one-shot retry after transient error",
            );
          }
        } else {
          // Permanent error or max retries exhausted: disable.
          // Note: deleteAfterRun:true only triggers on ok (see shouldDelete above),
          // so exhausted-retry jobs are disabled but intentionally kept in the store
          // to preserve the error state for inspection.
          job.enabled = false;
          job.state.nextRunAtMs = undefined;
          terminalOneShot = retryDecision.reason !== "aborted";
          state.deps.log.warn(
            {
              jobId: job.id,
              jobName: job.name,
              consecutiveErrors: retryDecision.consecutiveErrors,
              error: result.error,
              reason: retryDecision.reason,
              retryCategory: retryDecision.retryCategory,
            },
            "cron: disabling one-shot job after error",
          );
        }
      }
      if (
        (terminalOneShot && runFailed) ||
        (result.status === "ok" && completionStatus === "failed")
      ) {
        // Only an explicit enable releases this fresh slot. Never reuse the failed receipt.
        job.state.forcePreservedNextRunAtMs = Math.max(result.endedAt, result.startedAt + 1);
      }
    } else if (
      job.schedule.kind === "on-exit" &&
      opts.onExitWatcherCompletion &&
      result.status === "error"
    ) {
      // Re-enabling would rerun the completed watched command, even for a transient error.
      job.enabled = false;
      job.state.nextRunAtMs = undefined;
      terminalOneShot = result.errorClassification?.kind !== "aborted";
    } else if (opts.scheduleMode === "preserve") {
      const preservedNextRunAtMs = previousScheduleState.nextRunAtMs;
      // A success after failures ends their backoff or a provider's rate-limit wait, so an
      // earlier natural slot replaces the delayed one. Paced and trigger jobs keep their floors.
      const naturalNext =
        preservedNextRunAtMs !== undefined &&
        result.status === "ok" &&
        previousConsecutiveErrors > 0 &&
        isJobEnabled(job) &&
        isRecurringTimeSchedule(job.schedule) &&
        job.pacing === undefined &&
        !job.trigger
          ? computeNaturalNext(true, result.endedAt)
          : undefined;
      if (
        preservedNextRunAtMs !== undefined &&
        naturalNext !== undefined &&
        naturalNext < preservedNextRunAtMs
      ) {
        job.state.nextRunAtMs = naturalNext;
      } else {
        // Forced recurring or disabled one-shot runs cannot change a scheduled
        // slot. Preserve its absence, or its timestamp and paced provenance.
        job.state.nextRunAtMs = preservedNextRunAtMs;
        job.state.pacedNextRunAtMs = previousScheduleState.pacedNextRunAtMs;
        job.state.forcePreservedNextRunAtMs = preservedNextRunAtMs;
      }
    } else if (result.status === "error" && isJobEnabled(job)) {
      const retryDecision = resolveTransientCronRetryDecision({
        error: result.error,
        errorClassification: result.errorClassification,
        lastErrorReason: job.state.lastErrorReason,
        executionStarted: result.executionStarted,
        consecutiveErrors: job.state.consecutiveErrors,
      });
      // Within the quick-retry budget the next run is at most minutes away, whether it is the
      // retry itself or an earlier natural slot, so a provider outage holds notifications.
      // A provider reset moves the quick retry to it, holding no alert once past this backoff.
      // A reset past the schedule's own next slot skips quick retries for the first slot after
      // it: an off-slot time there is one schedule maintenance would move earlier again.
      const holdsForRetry =
        retryDecision.retryable &&
        retryDecision.backoffMs !== undefined &&
        retryFloorMs <= result.endedAt + retryDecision.backoffMs &&
        holdsFailureNotificationForRetry(job, result, retryDecision.retryCategory);
      let normalNext: number | undefined;
      let normalNextComputed = false;
      const computeNormalNext = () => {
        if (!normalNextComputed) {
          const paced = previousScheduleState.pacedNextRunAtMs;
          // A paced slot before the provider's reset would only hit the limit again.
          normalNext =
            paced !== undefined && paced >= retryFloorMs
              ? paced
              : computeNaturalNext(retryDecision.retryable || previousConsecutiveErrors > 0);
          normalNextComputed = true;
        }
        return normalNext;
      };
      if (
        retryDecision.retryable &&
        retryDecision.backoffMs !== undefined &&
        (retryFloorMs <= result.endedAt + retryDecision.backoffMs ||
          retryFloorMs < (computeNaturalNext(true, result.endedAt) ?? 0))
      ) {
        normalNext = computeNormalNext();
        if (normalNext === undefined) {
          // Preserve the unresolved-cron guard: do not synthesize a
          // retry when the schedule cannot produce a next scheduled slot.
        } else {
          const retryNextRunAtMs = scheduleNextRun(
            Math.max(result.endedAt + retryDecision.backoffMs, retryFloorMs),
          );
          if (retryNextRunAtMs === undefined) {
            return finish();
          }
          if (retryNextRunAtMs < normalNext) {
            pendingTransientRetry = holdsForRetry;
            state.deps.log.info(
              {
                jobId: job.id,
                jobName: job.name,
                consecutiveErrors: retryDecision.consecutiveErrors,
                backoffMs: retryDecision.backoffMs,
                nextRunAtMs: job.state.nextRunAtMs,
                normalNextRunAtMs: normalNext,
                retryCategory: retryDecision.retryCategory,
              },
              "cron: scheduling recurring retry after transient error",
            );
            return finish();
          }
        }
      }
      // Apply exponential backoff for errored jobs to prevent retry storms.
      const backoff = errorBackoffMs(
        job.state.consecutiveErrors ?? 1,
        DEFAULT_ERROR_BACKOFF_SCHEDULE_MS,
      );
      normalNext = computeNormalNext();
      if (normalNext === undefined && job.schedule.kind === "every") {
        scheduleNextRun(undefined);
        return finish();
      }
      const backoffNext = scheduleNextRun(result.endedAt + backoff);
      if (backoffNext === undefined) {
        return finish();
      }
      // Use whichever is later: the natural next run or the backoff delay.
      job.state.nextRunAtMs =
        job.schedule.kind === "cron"
          ? resolveCronNextRunWithLowerBound({
              state,
              job,
              naturalNext: normalNext,
              lowerBoundMs: backoffNext,
              deferredNotifications: opts.deferredNotifications,
            })
          : normalNext !== undefined
            ? Math.max(normalNext, backoffNext)
            : backoffNext;
      pendingTransientRetry = holdsForRetry && job.state.nextRunAtMs !== undefined;
      state.deps.log.info(
        {
          jobId: job.id,
          consecutiveErrors: job.state.consecutiveErrors,
          backoffMs: backoff,
          nextRunAtMs: job.state.nextRunAtMs,
        },
        "cron: applying error backoff",
      );
    } else if (
      isJobEnabled(job) &&
      result.status === "ok" &&
      job.pacing !== undefined &&
      result.nextCheck !== undefined
    ) {
      // Pacing bounds are the explicit per-job cadence contract. Do not apply
      // normal schedule floors here; that would change the promised clamp.
      const pacedNextRunAtMs = resolvePacedNextRunAtMs({
        nowMs: result.endedAt,
        delayMs: result.nextCheck.delayMs,
        pacing: job.pacing,
      });
      // The operator trigger floor is a safety policy and outranks a job-local
      // pacing bound. Non-trigger jobs retain the exact pacing clamp contract.
      const nextRunAtMs = scheduleNextRun(
        job.trigger
          ? Math.max(
              pacedNextRunAtMs ?? Number.NaN,
              result.endedAt + Math.max(MIN_REFIRE_GAP_MS, resolveCronTriggerMinIntervalMs()),
            )
          : pacedNextRunAtMs,
      );
      job.state.pacedNextRunAtMs = nextRunAtMs;
    } else if (isJobEnabled(job)) {
      const naturalNext = computeNaturalNext(
        previousConsecutiveErrors > 0 || previousRunInterruptedByRestart,
      );
      if (job.schedule.kind === "cron") {
        // Safety net: ensure the next fire is at least MIN_REFIRE_GAP_MS
        // after the current run ended.  Prevents spin-loops when the
        // schedule computation lands in the same second due to
        // timezone/croner edge cases.
        // Trigger schedules obey the operator floor even when a cron expression
        // would otherwise refire sooner after a successful payload run.
        const minNext =
          result.endedAt +
          Math.max(MIN_REFIRE_GAP_MS, job.trigger ? resolveCronTriggerMinIntervalMs() : 0);
        job.state.nextRunAtMs = resolveCronNextRunWithLowerBound({
          state,
          job,
          naturalNext,
          lowerBoundMs: minNext,
          deferredNotifications: opts.deferredNotifications,
        });
      } else {
        const triggerNext =
          naturalNext !== undefined && job.trigger
            ? Math.max(naturalNext, result.endedAt + resolveCronTriggerMinIntervalMs())
            : naturalNext;
        job.state.nextRunAtMs = triggerNext;
        if (triggerNext !== undefined || job.schedule.kind === "every") {
          scheduleNextRun(triggerNext);
        }
      }
    } else {
      job.state.nextRunAtMs = undefined;
    }
  }

  return finish();
}

/** Commits payload-script state only after the complete cron run succeeds. */
export function applyScriptRunResult(
  job: CronJob,
  result: Pick<
    CronRunFinalizationOutcome,
    "completionStatus" | "scriptStateChanged" | "scriptState"
  >,
  opts?: { triggerOwnership?: CronTriggerOwnership },
): void {
  if (
    opts?.triggerOwnership !== "stale" &&
    result.completionStatus === "succeeded" &&
    result.scriptStateChanged === true
  ) {
    job.state.triggerState = result.scriptState;
  }
}

/** Applies a quiet trigger tick without mutating normal run-history state. */
export function applyTriggerNoFireResult(
  state: CronJobPolicyContext,
  job: CronJob,
  result: { startedAt: number; endedAt: number; triggerEval: CronTriggerEvalOutcome },
  opts: {
    scheduleMode?: "advance" | "immediate-preserve" | "stale-preserve";
    triggerOwnership?: CronTriggerOwnership;
    replay?: boolean;
    deferredNotifications: DeferredCronNotifications;
  },
): void {
  const previousNextRunAtMs = job.state.nextRunAtMs;
  const previousPacedNextRunAtMs = job.state.pacedNextRunAtMs;
  const previousForcePreservedNextRunAtMs = job.state.forcePreservedNextRunAtMs;
  job.state.queuedAtMs = undefined;
  job.state.runningAtMs = undefined;
  job.state.runningReceiptId = undefined;
  delete job.state.runningScheduleChangeId;
  // A completed quiet check ends any waiting episode, like a payload run's completion.
  delete job.state.admissionDeferred;
  job.updatedAtMs = result.endedAt;
  if (opts.triggerOwnership !== "stale") {
    // A non-firing evaluation is successful scheduler work, not a payload run;
    // reset error streaks, but preserve delivery history and its alert cooldown.
    job.state.consecutiveErrors = 0;
    delete job.state.consecutiveAuthErrors;
    job.state.scheduleErrorCount = 0;
    applyTriggerEvaluationState(job, result.triggerEval, result.endedAt);
    resolveFailureIncident(job, { triggerOnly: true });
  }
  if (opts.scheduleMode === "immediate-preserve" || opts.scheduleMode === "stale-preserve") {
    job.state.nextRunAtMs = previousNextRunAtMs;
    job.state.pacedNextRunAtMs = previousPacedNextRunAtMs;
    // A stale wake preserves the operator's complete schedule; only an actual
    // force run may create the marker that exempts its slot from repair.
    job.state.forcePreservedNextRunAtMs =
      opts.scheduleMode === "immediate-preserve"
        ? previousNextRunAtMs
        : previousForcePreservedNextRunAtMs;
    return;
  }
  job.state.pacedNextRunAtMs = undefined;
  job.state.forcePreservedNextRunAtMs = undefined;
  try {
    // Job-level computation keeps per-job cron staggering intact on quiet
    // ticks; raw schedule math would collapse watchers onto exact boundaries.
    const naturalNext = computeJobNextRunAtMs(job, result.endedAt);
    const floorMs = Math.max(MIN_REFIRE_GAP_MS, resolveCronTriggerMinIntervalMs());
    // Quiet ticks still advance the schedule; the floor prevents scripts from
    // becoming a headless hot loop even when cron resolves inside the window.
    job.state.nextRunAtMs = naturalNext;
    if (naturalNext !== undefined || job.schedule.kind === "every") {
      assignNextRunAtMs({
        state,
        job,
        candidate:
          naturalNext === undefined ? undefined : Math.max(naturalNext, result.endedAt + floorMs),
        deferredNotifications: opts.deferredNotifications,
      });
    }
  } catch (err) {
    recordScheduleComputeError({
      state,
      job,
      err,
      deferredNotifications: opts.deferredNotifications,
    });
  }
}

/** Applies one outcome to a row already re-read under the runtime write transaction. */
export function applyOutcomeToAuthoritativeJob(
  state: CronJobPolicyContext,
  job: CronJob,
  result: CronRunFinalizationOutcome,
  opts: {
    deferredNotifications: DeferredCronNotifications;
    triggerStateRetired?: boolean;
    // A requested run retains startup bookkeeping even when it advances ordinary cadence.
    request?: {
      preserveCadence: boolean;
      manualRunNow?: boolean;
      scheduleOwnershipAtMs: number;
      onExitWatcherCompletion?: boolean;
    };
  },
): boolean {
  const scheduleOwnership = resolveCronRunScheduleOwnership({
    admittedJob: result.job,
    currentJob: job,
    activeJobMarker: result.activeJobMarker,
  });
  const triggerOwnership = opts.triggerStateRetired
    ? "stale"
    : resolveCronRunTriggerOwnership({
        admittedJob: result.job,
        currentJob: job,
        activeJobMarker: result.activeJobMarker,
      });

  if (result.status === "ok" && result.triggerEval && !result.triggerEval.fired) {
    // Quiet trigger ticks intentionally emit no finished event: run history,
    // plugin hooks, and completion notifications represent payload runs only.
    applyTriggerNoFireResult(
      state,
      job,
      {
        startedAt: result.startedAt,
        endedAt: result.endedAt,
        triggerEval: result.triggerEval,
      },
      {
        scheduleMode:
          scheduleOwnership === "stale"
            ? "stale-preserve"
            : opts.request?.preserveCadence
              ? "immediate-preserve"
              : "advance",
        triggerOwnership,
        deferredNotifications: opts.deferredNotifications,
      },
    );
    if (!opts.request) {
      job.state.startupCatchupAtMs = undefined;
    }
    if (!opts.request && scheduleOwnership === "current") {
      // Quiet ticks consume their old pacing slot. Only an in-flight schedule
      // edit owns a replacement override that must survive finalization.
      job.state.pacedNextRunAtMs = undefined;
    }
    return false;
  }

  const ownsOnceDisarm =
    scheduleOwnership === "current" ||
    (result.onceIntervalChangeId !== undefined &&
      result.onceIntervalChangeId === job.state.runningScheduleChangeId);
  const shouldDelete = applyJobResult(state, job, result, {
    scheduleMode:
      opts.request?.preserveCadence && scheduleOwnership === "current" ? "preserve" : "advance",
    scheduleOwnership,
    scheduleOwnershipAtMs: opts.request?.scheduleOwnershipAtMs,
    onExitWatcherCompletion: opts.request?.onExitWatcherCompletion,
    manualRunNow: opts.request?.manualRunNow,
    deferredNotifications: opts.deferredNotifications,
  });
  applyTriggerRunResult(job, result, { ownsOnceDisarm, triggerOwnership });
  applyScriptRunResult(job, result, { triggerOwnership });
  if (opts.request) {
    if (job.schedule.kind === "stream") {
      job.state.nextRunAtMs = undefined;
    }
  } else if (!result.interruptedByRestart) {
    job.state.startupCatchupAtMs = undefined;
  }

  return shouldDelete;
}
