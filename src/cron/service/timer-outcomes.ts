import { isDeepStrictEqual } from "node:util";
import { keepsLearning } from "../../agents/knowledge-scribe-scope.js";
import { resolveCronTriggerMinIntervalMs } from "../../config/cron-limits.js";
import { ACTIVE_WINDOW_LOOKAHEAD_MS, firstCronActiveTimeInRange } from "../active-hours.js";
import type { CronActiveJobMarker } from "../active-jobs.js";
import { resolveAdmittedCronCompletionStatus } from "../completion-status.js";
import { STARTUP_INTERRUPTED_ERROR } from "../execution-error-constants.js";
import { recordNoticeRefusal } from "../notice-refusal.js";
import { resolvePacedNextRunAtMs } from "../pacing.js";
import { isPluginCommandCronJob } from "../plugin-command-schedule.js";
import { normalizeCronRunDiagnostics, summarizeCronRunDiagnostics } from "../run-diagnostics.js";
import { cronSchedulingInputsEqual, sameLearningTarget } from "../schedule-identity.js";
import { isDetachedCronSessionTarget } from "../session-target.js";
import type {
  CronRunEventPlan,
  CronRunFinalizationOutcome,
} from "../store/runtime-worker.types.js";
import type {
  CronFailureNotificationDelivery,
  CronJob,
  CronStoredJob,
  CronTriggerEvalOutcome,
} from "../types.js";
import { resetFailureNotificationDelivery } from "./failure-alert-state.js";
import {
  finalizeAutomationChecks,
  failureNotificationDeliveryFromJobState,
  finalizeCronFailureNotifications,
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
  shouldPreserveEveryAnchor,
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

function safeLearningRetryAt(result: CronJobRunResult) {
  return (result.hadPotentialSideEffects === false || result.learningEffectsVerified === true) &&
    result.executionStarted !== false &&
    result.errorClassification?.kind === "reason" &&
    result.errorClassification.reason === "rate_limit"
    ? result.errorClassification.learningRetryAtMs
    : undefined;
}

export function applyJobResult(
  state: CronJobPolicyContext,
  job: CronStoredJob,
  result: CronJobRunResult &
    Pick<
      CronRunFinalizationOutcome,
      "errorReason" | "hasNoticeOverflow" | "onceDisarmBlocked" | "triggerEval" | "ifEnabledRun"
    >,
  opts: {
    eventPlan?: CronRunEventPlan;
    primaryDelivery?: CronFailureNotificationDelivery;
    scheduleMode?: "advance" | "preserve";
    triggeredCronRetryAfterMs?: number;
    scheduleOwnership?: CronScheduleOwnership;
    scheduleOwnershipAtMs?: number;
    replacedOneShot?: boolean;
    replay?: boolean;
    replaySchedule?: { nextRunAtMs?: number };
    onExitWatcherCompletion?: boolean;
    oneShotFailedAttempts?: number;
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
    lastRunAtMs: job.state.lastRunAtMs,
    lastRunIncomplete:
      job.state.lastRunStatus === "skipped" ||
      job.state.lastDeliveryStatus === "not-delivered" ||
      job.state.lastDeliveryStatus === "unknown",
    nextRunAtMs: job.state.nextRunAtMs,
    pacedNextRunAtMs: job.state.pacedNextRunAtMs,
    forcePreservedNextRunAtMs: job.state.forcePreservedNextRunAtMs,
  };
  const oneShotOccurrenceAtMs =
    opts.scheduleMode === "preserve"
      ? resolveManualOneShotOccurrenceAtMs(job, opts.scheduleOwnershipAtMs ?? result.startedAt)
      : undefined;
  const preserveEveryAnchor = shouldPreserveEveryAnchor(job);
  delete job.state.admissionDeferred;
  job.state.queuedAtMs = undefined;
  job.state.runningAtMs = undefined;
  job.state.runningReceiptId = undefined;
  if (result.status !== "error" || !isRecurringTimeSchedule(job.schedule)) {
    delete job.state.runningScheduleChangeId;
  }
  job.state.pacedNextRunAtMs = undefined;
  job.state.forcePreservedNextRunAtMs = undefined;
  job.state.lastRunAtMs = result.startedAt;
  recordNoticeRefusal(job.state, result);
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
  const primaryDelivery = opts.primaryDelivery ?? deliveryState;
  job.state.lastDelivered = primaryDelivery.delivered;
  job.state.lastDeliveryStatus = primaryDelivery.status;
  job.state.deliverySuppressionReason = deliveryState.deliverySuppressionReason;
  job.state.lastDeliveryError = primaryDelivery.error;
  const previousAlert = failureNotificationDeliveryFromJobState(job);
  job.updatedAtMs = result.endedAt;
  const completionStatus =
    result.completionStatus ??
    resolveAdmittedCronCompletionStatus(
      job,
      result.status,
      deliveryState.status,
      deliveryState.deliverySuppressionReason,
    );
  // A later failure can be suppressed before alert selection (for example,
  // below threshold). Only recovery or a new alert retires a pending renewal.
  const pendingAlert =
    previousAlert?.status === "unknown" &&
    (result.status === "skipped" || job.state.failureAlertIncident?.renewalAlert !== undefined);
  if (
    (previousAlert?.status !== "not-delivered" && !pendingAlert) ||
    completionStatus === "succeeded"
  ) {
    resetFailureNotificationDelivery(job);
  }

  const runFailed =
    result.status === "error" &&
    !result.interruptedByRestart &&
    result.errorClassification?.kind !== "aborted";
  const occurrenceStopped =
    result.errorClassification?.kind === "permanent" &&
    result.errorClassification.recovery === "occurrence";
  const learning =
    keepsLearning(job) &&
    !opts.replaySchedule &&
    !result.parentUnavailable &&
    !result.admissionDeferred;
  const learningProviderLimit =
    job.state.lastErrorReason === "rate_limit" || result.rateLimitResetAt !== undefined;
  const previousConsecutiveErrors = normalizeConsecutiveErrors(job.state.consecutiveErrors);
  const pendingLearningWait =
    learning &&
    previousConsecutiveErrors > 0 &&
    previousScheduleState.pacedNextRunAtMs !== undefined &&
    previousScheduleState.pacedNextRunAtMs > result.endedAt
      ? previousScheduleState.pacedNextRunAtMs
      : undefined;
  const cooldownBeforeStart =
    result.executionStarted === false &&
    result.hadPotentialSideEffects === false &&
    result.errorClassification?.kind === "reason" &&
    result.errorClassification.reason === "rate_limit";
  const learningRetryAtMs =
    learning && runFailed
      ? cooldownBeforeStart
        ? pendingLearningWait
        : safeLearningRetryAt(result)
      : undefined;
  const billingWait = job.state.lastErrorReason === "billing" ? pendingLearningWait : undefined;
  const retryFloorMs =
    result.status === "error" ? Math.max(result.rateLimitResetAt ?? 0, billingWait ?? 0) : 0;
  const uncertainLearningWrite =
    result.hadPotentialSideEffects === true && !result.learningEffectsVerified;
  const computeNaturalNext = (
    restartInterval: boolean,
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
  const alertConfig = resolveFailureAlert(
    state,
    job,
    result.delivery?.resolved,
    result.triggerEval?.fired !== false,
  );
  if (result.status === "error") {
    if (runFailed && !opts.replacedOneShot) {
      job.state.consecutiveErrors = previousConsecutiveErrors + 1;
    }
    job.state.consecutiveSkipped = 0;
  } else if (result.status === "skipped") {
    job.state.consecutiveErrors = pendingLearningWait === undefined ? 0 : previousConsecutiveErrors;
    job.state.consecutiveSkipped = (job.state.consecutiveSkipped ?? 0) + 1;
  } else {
    job.state.consecutiveErrors = 0;
    job.state.consecutiveSkipped = 0;
    if (completionStatus === "succeeded") {
      job.state.lastFailureAlertAtMs = undefined;
    }
  }

  const preserveOneShotSchedule = oneShotOccurrenceAtMs !== undefined;
  const ownsSchedule = opts.scheduleOwnership !== "stale";
  const isOneShotSchedule = job.schedule.kind === "at" || job.schedule.kind === "on-exit";
  const stopRequested = result.nextCheck?.delayMs === Infinity;
  const nextCheck = stopRequested ? undefined : result.nextCheck;
  const stopsAfterRun = stopRequested && completionStatus === "succeeded" && Boolean(result.result);
  const finished = result.result?.outcome === "done";
  const oneShotNextCheck =
    ownsSchedule &&
    !stopsAfterRun &&
    !result.hasNoticeOverflow &&
    !preserveOneShotSchedule &&
    !opts.replaySchedule &&
    isJobEnabled(job) &&
    isCronOneShotContinuationJob(job) &&
    result.status === "ok"
      ? nextCheck
      : undefined;
  const restartRetryAtMs =
    opts.scheduleMode !== "preserve" &&
    result.interruptedByRestart &&
    !result.hadPotentialSideEffects
      ? resolveCronRestartRetryAtMs(job, result.startedAt, result.endedAt)
      : undefined;
  const completedOneShot =
    ownsSchedule &&
    isOneShotSchedule &&
    (job.schedule.kind !== "on-exit" ||
      opts.scheduleMode !== "preserve" ||
      opts.onExitWatcherCompletion === true) &&
    !preserveOneShotSchedule &&
    !oneShotNextCheck &&
    !result.hasNoticeOverflow &&
    completionStatus === "succeeded";
  const shouldDelete =
    completedOneShot && job.lifetime === undefined && job.deleteAfterRun === true;
  let terminalOneShot = false;
  let pendingTransientRetry = false;
  const applyReplaySchedule = () => {
    const nextRunAtMs = job.state.autoDisabled ? undefined : opts.replaySchedule?.nextRunAtMs;
    job.state.nextRunAtMs = nextRunAtMs === undefined ? undefined : scheduleNextRun(nextRunAtMs);
  };
  let sameOccurrence =
    !ownsSchedule ||
    preserveOneShotSchedule ||
    (opts.scheduleMode === "preserve" && !isOneShotSchedule);
  if (!sameOccurrence && job.state.restartRetryConsumed) {
    job.state.restartRetryConsumed = true;
  }
  const finish = () => {
    if (!sameOccurrence) {
      delete job.state.restartRetryConsumed;
    }
    if (opts.replaySchedule && job.schedule.kind !== "at") {
      applyReplaySchedule();
    }
    if (shouldDelete || job.schedule.kind === "event") {
      job.state.nextRunAtMs = undefined;
    }
    if (
      ownsSchedule &&
      result.status === "error" &&
      !learning &&
      previousScheduleState.pacedNextRunAtMs !== undefined
    ) {
      job.state.pacedNextRunAtMs = job.state.nextRunAtMs;
    }
    if (billingWait !== undefined && ownsSchedule) {
      job.state.forcePreservedNextRunAtMs = job.state.nextRunAtMs;
    }
    if (!result.parentUnavailable) {
      finalizeCronFailureNotifications(state, {
        eventPlan: opts.eventPlan,
        job,
        alertConfig,
        result,
        completionStatus,
        terminalOneShot,
        pendingTransientRetry,
        previousAlert,
        replay: opts.replay,
        deferredNotifications: opts.deferredNotifications,
      });
    }
    if (result.parentUnavailable && ownsSchedule && previousScheduleState.enabled) {
      job.enabled = false;
      job.state.nextRunAtMs = undefined;
      if (!opts.replay) {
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
        (previousScheduleState.enabled || result.hadPotentialSideEffects === true) &&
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

  if (!ownsSchedule) {
    if (learning) {
      job.state.consecutiveErrors = previousConsecutiveErrors;
    }
    job.enabled = previousScheduleState.enabled;
    job.state.nextRunAtMs = previousScheduleState.nextRunAtMs;
    job.state.pacedNextRunAtMs = previousScheduleState.pacedNextRunAtMs;
    job.state.forcePreservedNextRunAtMs = previousScheduleState.forcePreservedNextRunAtMs;
  } else if (!shouldDelete) {
    const permanentFailure =
      result.status === "error" && result.errorClassification?.kind === "permanent"
        ? result.errorClassification
        : undefined;
    const canRecover =
      job.schedule.kind === "at"
        ? permanentFailure?.recovery !== undefined
        : permanentFailure?.recovery === "occurrence" ||
          (isRecurringTimeSchedule(job.schedule) && permanentFailure?.recovery === "schedule");
    const ownerRefused = Boolean(job.ownerProfileId) && result.executionStarted === false;
    if (
      completedOneShot &&
      job.lifetime !== undefined &&
      opts.replaySchedule?.nextRunAtMs === undefined
    ) {
      job.enabled = false;
      job.state.nextRunAtMs = undefined;
      if (job.lifetime === "temporary" && (!result.result || finished)) {
        job.state.retiredAtMs = result.endedAt;
      }
    } else if (
      stopsAfterRun &&
      (job.schedule.kind !== "at" || preserveOneShotSchedule) &&
      (isJobEnabled(job) ||
        (finished && job.lifetime === "temporary" && job.state.retiredAtMs === undefined))
    ) {
      job.enabled = false;
      job.state.nextRunAtMs = undefined;
      if (finished && job.lifetime === "temporary") {
        job.state.retiredAtMs = result.endedAt;
      }
      opts.deferredNotifications.push({
        kind: "auto-disabled",
        skipRepairAfterPost: true,
        job: cronNotificationJob(job),
        text: `Automation "${job.name || job.id}" is ${finished ? "finished and now off" : "now off"}. Its last run in Automations says why.\nTo start it again, ask here or turn it back on in Automations.`,
      });
    } else if (permanentFailure && (isPluginCommandCronJob(job) || (ownerRefused && !canRecover))) {
      job.enabled = false;
      job.state.nextRunAtMs = undefined;
      job.state.startupCatchupAtMs = undefined;
      terminalOneShot = isOneShotSchedule && runFailed;
    } else if (job.schedule.kind === "event") {
      job.state.nextRunAtMs = undefined;
    } else if (preserveOneShotSchedule) {
      job.state.nextRunAtMs = previousScheduleState.nextRunAtMs;
      job.state.pacedNextRunAtMs = previousScheduleState.pacedNextRunAtMs;
      job.state.forcePreservedNextRunAtMs = oneShotOccurrenceAtMs;
    } else if (opts.replaySchedule && job.schedule.kind === "at") {
      applyReplaySchedule();
      job.enabled = job.state.nextRunAtMs !== undefined;
    } else if (restartRetryAtMs !== undefined) {
      if (opts.eventPlan && !job.pacing && isRecurringTimeSchedule(job.schedule)) {
        opts.eventPlan.nextOccurrenceAtMs = computeNaturalNext(true);
      }
      job.state.nextRunAtMs = restartRetryAtMs;
      job.state.startupCatchupAtMs = restartRetryAtMs;
      const sessionId = isDetachedCronSessionTarget(job.sessionTarget) && result.sessionId?.trim();
      job.state.restartRetryConsumed = sessionId ? { sessionId } : true;
      sameOccurrence = true;
    } else if (
      opts.scheduleMode !== "preserve" &&
      result.interruptedByRestart &&
      !result.hadPotentialSideEffects &&
      job.state.restartRetryConsumed &&
      isJobEnabled(job)
    ) {
      if (job.schedule.kind === "at") {
        job.enabled = false;
        job.state.oneShotEnded = true;
        job.state.nextRunAtMs = undefined;
      } else {
        scheduleNextRun(computeNaturalNext(true));
      }
    } else if (
      learning &&
      learningRetryAtMs === undefined &&
      runFailed &&
      !occurrenceStopped &&
      (learningProviderLimit ||
        (pendingLearningWait !== undefined && uncertainLearningWrite) ||
        previousConsecutiveErrors >= 2)
    ) {
      job.enabled = false;
      job.state.nextRunAtMs = undefined;
      job.state.lastError =
        (learningProviderLimit
          ? "Paused: provider limit reached. "
          : "Paused after unsuccessful batches. ") + (result.error ?? "Check Recent runs.");
      if (uncertainLearningWrite) {
        job.state.lastError += " Verify earlier writes before enabling learning again.";
      } else if (
        job.state.lastErrorReason === "auth" ||
        job.state.lastErrorReason === "auth_permanent"
      ) {
        job.state.lastError += " Sign in to your provider before enabling learning again.";
      } else if (job.state.lastErrorReason === "billing") {
        job.state.lastError +=
          " Check billing on your provider account before enabling learning again.";
      }
    } else if (
      learning &&
      isJobEnabled(job) &&
      (learningRetryAtMs !== undefined ||
        (pendingLearningWait !== undefined &&
          billingWait === undefined &&
          result.status !== "ok") ||
        (result.nextCheck && result.status === "ok") ||
        (result.admissionDeferredReason === "active-hours" &&
          (result.ifEnabledRun || previousScheduleState.pacedNextRunAtMs !== undefined)))
    ) {
      const due = Math.max(
        result.status === "ok" ? 0 : (previousScheduleState.pacedNextRunAtMs ?? 0),
        learningRetryAtMs ?? 0,
        retryFloorMs,
        result.endedAt +
          (runFailed
            ? errorBackoffMs(job.state.consecutiveErrors ?? 1)
            : (result.nextCheck?.delayMs ?? MIN_REFIRE_GAP_MS)),
      );
      job.state.pacedNextRunAtMs = scheduleNextRun(
        firstCronActiveTimeInRange(
          job.activeHours,
          due,
          due + ACTIVE_WINDOW_LOOKAHEAD_MS,
          state.deps.resolveUserTimezone?.(),
        ) ?? computeNaturalNext(true, due - 1),
      );
    } else if (oneShotNextCheck) {
      job.state.pacedNextRunAtMs = scheduleNextRun(
        result.endedAt + Math.max(MIN_REFIRE_GAP_MS, oneShotNextCheck.delayMs),
      );
    } else if (job.schedule.kind === "at" && isJobEnabled(job)) {
      if (result.status === "ok" || result.status === "skipped") {
        job.enabled = false;
        job.state.nextRunAtMs = undefined;
      } else if (result.status === "error") {
        const retryDecision = resolveTransientCronRetryDecision({
          error: result.error,
          errorClassification: result.errorClassification,
          lastErrorReason: job.state.lastErrorReason,
          executionStarted: result.executionStarted,
          hadPotentialSideEffects: result.hadPotentialSideEffects,
          consecutiveErrors:
            opts.oneShotFailedAttempts === undefined
              ? job.state.consecutiveErrors
              : Math.min(
                  normalizeConsecutiveErrors(job.state.consecutiveErrors),
                  opts.oneShotFailedAttempts + (runFailed ? 1 : 0),
                ),
        });
        if (retryDecision.retryable && retryDecision.backoffMs !== undefined) {
          const backoffAtMs = result.endedAt + retryDecision.backoffMs;
          if (scheduleNextRun(Math.max(backoffAtMs, retryFloorMs)) !== undefined) {
            sameOccurrence = true;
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
        job.state.forcePreservedNextRunAtMs = Math.max(result.endedAt, result.startedAt + 1);
      }
    } else if (
      job.schedule.kind === "on-exit" &&
      opts.onExitWatcherCompletion &&
      result.status === "error"
    ) {
      job.enabled = result.failureNotificationDetail?.kind === "sender-not-owner";
      job.state.nextRunAtMs = undefined;
      if (job.enabled) {
        delete job.state.oneShotEnded;
      } else {
        terminalOneShot = result.errorClassification?.kind !== "aborted";
      }
    } else if (opts.scheduleMode === "preserve") {
      const { nextRunAtMs, lastRunAtMs, lastRunIncomplete, forcePreservedNextRunAtMs } =
        previousScheduleState;
      if (opts.triggeredCronRetryAfterMs !== undefined && completionStatus === "succeeded") {
        const naturalNext =
          nextRunAtMs === undefined
            ? undefined
            : computeNaturalNext(true, opts.triggeredCronRetryAfterMs);
        if (naturalNext !== undefined && nextRunAtMs !== undefined && nextRunAtMs < naturalNext) {
          const nextAfterCompletion = computeNaturalNext(true);
          job.state.nextRunAtMs =
            nextAfterCompletion === undefined
              ? undefined
              : Math.max(nextAfterCompletion, result.endedAt + resolveCronTriggerMinIntervalMs());
          return finish();
        }
      }
      const naturalNext =
        nextRunAtMs !== undefined &&
        nextRunAtMs > result.startedAt &&
        nextRunAtMs !== job.state.startupCatchupAtMs &&
        result.status === "ok" &&
        (previousConsecutiveErrors > 0 || lastRunIncomplete) &&
        isJobEnabled(job) &&
        isRecurringTimeSchedule(job.schedule) &&
        job.pacing === undefined &&
        !job.trigger
          ? computeNaturalNext(true, Math.min(result.endedAt, nextRunAtMs - 1))
          : undefined;
      const earlyRetry =
        nextRunAtMs !== undefined &&
        naturalNext !== undefined &&
        nextRunAtMs < naturalNext &&
        nextRunAtMs !== forcePreservedNextRunAtMs &&
        (job.schedule.kind !== "every" ||
          (lastRunAtMs !== undefined && nextRunAtMs < lastRunAtMs + job.schedule.everyMs));
      if (
        naturalNext !== undefined &&
        nextRunAtMs !== undefined &&
        ((previousConsecutiveErrors > 0 && naturalNext < nextRunAtMs) ||
          (earlyRetry && completionStatus === "succeeded"))
      ) {
        job.state.nextRunAtMs = naturalNext;
      } else {
        job.state.nextRunAtMs = nextRunAtMs;
        job.state.pacedNextRunAtMs = previousScheduleState.pacedNextRunAtMs;
        job.state.forcePreservedNextRunAtMs = nextRunAtMs;
      }
    } else if (result.status === "error" && isJobEnabled(job)) {
      const retryDecision = resolveTransientCronRetryDecision({
        error: result.error,
        errorClassification: result.errorClassification,
        lastErrorReason: job.state.lastErrorReason,
        executionStarted: result.executionStarted,
        hadPotentialSideEffects: result.hadPotentialSideEffects,
        consecutiveErrors: job.state.consecutiveErrors,
      });
      const holdsForRetry =
        retryDecision.retryable &&
        retryDecision.backoffMs !== undefined &&
        retryFloorMs <= result.endedAt + retryDecision.backoffMs &&
        holdsFailureNotificationForRetry(job, result, retryDecision.retryCategory);
      let normalNext: number | undefined;
      let normalNextComputed = false;
      const computeNormalNext = () => {
        if (!normalNextComputed) {
          const paced = learning ? undefined : previousScheduleState.pacedNextRunAtMs;
          normalNext =
            paced !== undefined &&
            paced >= retryFloorMs &&
            (!result.hadPotentialSideEffects || paced > result.startedAt)
              ? paced
              : computeNaturalNext(
                  retryDecision.retryable ||
                    result.hadPotentialSideEffects === true ||
                    previousConsecutiveErrors > 0,
                );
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
        if (normalNext !== undefined) {
          const retryNextRunAtMs = scheduleNextRun(
            Math.max(result.endedAt + retryDecision.backoffMs, retryFloorMs),
          );
          if (retryNextRunAtMs === undefined) {
            return finish();
          }
          if (retryNextRunAtMs < normalNext) {
            sameOccurrence = true;
            if (opts.eventPlan && !job.pacing) {
              opts.eventPlan.nextOccurrenceAtMs = normalNext;
            }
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
      !result.onceDisarmBlocked &&
      job.pacing !== undefined &&
      nextCheck !== undefined
    ) {
      const pacedNextRunAtMs = resolvePacedNextRunAtMs({
        nowMs: result.endedAt,
        delayMs: nextCheck.delayMs,
        pacing: job.pacing,
      });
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
      const naturalNext = computeNaturalNext(preserveEveryAnchor);
      if (job.schedule.kind === "cron") {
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
  delete job.state.admissionDeferred;
  job.updatedAtMs = result.endedAt;
  if (opts.triggerOwnership !== "stale") {
    job.state.consecutiveErrors = 0;
    job.state.scheduleErrorCount = 0;
    applyTriggerEvaluationState(job, result.triggerEval, result.endedAt, "quiet");
    resolveFailureIncident(job, { triggerOnly: true });
  }
  if (opts.scheduleMode === "immediate-preserve" || opts.scheduleMode === "stale-preserve") {
    job.state.nextRunAtMs = previousNextRunAtMs;
    job.state.pacedNextRunAtMs = previousPacedNextRunAtMs;
    job.state.forcePreservedNextRunAtMs =
      opts.scheduleMode === "immediate-preserve"
        ? previousNextRunAtMs
        : previousForcePreservedNextRunAtMs;
    return;
  }
  delete job.state.restartRetryConsumed;
  job.state.pacedNextRunAtMs = undefined;
  job.state.forcePreservedNextRunAtMs = undefined;
  try {
    const naturalNext = computeJobNextRunAtMs(job, result.endedAt, {
      preserveEveryAnchor: true,
    });
    const floorMs = Math.max(MIN_REFIRE_GAP_MS, resolveCronTriggerMinIntervalMs());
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

export function applyOutcomeToAuthoritativeJob(
  state: CronJobPolicyContext,
  job: CronJob,
  result: CronRunFinalizationOutcome,
  opts: {
    deferredNotifications: DeferredCronNotifications;
    eventPlan?: CronRunEventPlan;
    primaryDelivery?: CronFailureNotificationDelivery;
    triggerStateRetired?: boolean;
    oneShotFailedAttempts?: number;
    triggeredCronRetryAfterMs?: number;
    request?: {
      preserveCadence: boolean;
      scheduleOwnershipAtMs: number;
      onExitWatcherCompletion?: boolean;
    };
  },
): boolean {
  const scheduleOwnership =
    result.status === "error" &&
    keepsLearning(result.job) &&
    !sameLearningTarget(result.job, job) &&
    !(result.hadPotentialSideEffects && !result.learningEffectsVerified)
      ? "stale"
      : resolveCronRunScheduleOwnership({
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

  const wasEnabled = isJobEnabled(job);
  const reportChecks = () => {
    if (triggerOwnership === "current") {
      finalizeAutomationChecks(state, job, {
        checks: result.checks,
        triggerChecks: result.triggerEval?.checks,
        scheduled: !result.manualRun && scheduleOwnership === "current",
        terminalOneShot:
          wasEnabled &&
          !isJobEnabled(job) &&
          (job.schedule.kind === "at" || job.state.oneShotEnded === true),
        runAtMs: result.startedAt,
        deferredNotifications: opts.deferredNotifications,
      });
    }
  };

  if (result.status === "ok" && result.triggerEval && !result.triggerEval.fired) {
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
    reportChecks();
    if (!opts.request) {
      job.state.startupCatchupAtMs = undefined;
    }
    if (!opts.request && scheduleOwnership === "current") {
      job.state.pacedNextRunAtMs = undefined;
    }
    return false;
  }

  const ownsOnceDisarm =
    !result.onceDisarmBlocked &&
    (scheduleOwnership === "current" ||
      (result.onceIntervalChangeId !== undefined &&
        result.onceIntervalChangeId === job.state.runningScheduleChangeId));
  const editedDuringRun = !isDeepStrictEqual(
    [result.job.payload, result.job.description],
    [job.payload, job.description],
  );
  const runResult =
    editedDuringRun && result.nextCheck?.delayMs === Infinity
      ? { ...result, nextCheck: undefined }
      : result;
  const shouldDelete = applyJobResult(state, job, runResult, {
    eventPlan: opts.eventPlan,
    primaryDelivery: opts.primaryDelivery,
    scheduleMode:
      opts.request?.preserveCadence && scheduleOwnership === "current" && !keepsLearning(job)
        ? "preserve"
        : "advance",
    scheduleOwnership:
      scheduleOwnership === "stale" &&
      safeLearningRetryAt(result) !== undefined &&
      isJobEnabled(job) &&
      sameLearningTarget(result.job, job)
        ? "current"
        : scheduleOwnership,
    triggeredCronRetryAfterMs:
      triggerOwnership === "current" ? opts.triggeredCronRetryAfterMs : undefined,
    scheduleOwnershipAtMs: opts.request?.scheduleOwnershipAtMs,
    replacedOneShot: result.activeJobMarker?.oneShotMoved === true && job.schedule.kind === "at",
    onExitWatcherCompletion: opts.request?.onExitWatcherCompletion,
    oneShotFailedAttempts: opts.oneShotFailedAttempts,
    deferredNotifications: opts.deferredNotifications,
  });
  if (scheduleOwnership === "current" && job.schedule.kind === "at") {
    job.state.exposedNoticeThroughMs =
      result.status === "error" ? result.exposedNoticeThroughMs : undefined;
    job.state.unreadNoticeThroughMs =
      result.status === "error" ? result.unreadNoticeThroughMs : undefined;
  }
  applyTriggerRunResult(job, result, { ownsOnceDisarm, triggerOwnership });
  applyScriptRunResult(job, result, { triggerOwnership });
  if (!shouldDelete && result.status === "ok" && result.completionStatus === "succeeded") {
    reportChecks();
  }
  if (opts.request) {
    if (job.schedule.kind === "stream") {
      job.state.nextRunAtMs = undefined;
    }
  } else if (!result.interruptedByRestart || result.hadPotentialSideEffects) {
    job.state.startupCatchupAtMs = undefined;
  }

  return shouldDelete;
}
