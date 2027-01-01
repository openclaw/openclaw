import { resolveCronDeliveryPlan } from "../delivery-plan.js";
import { isCronTimeoutErrorText } from "../execution-error-constants.js";
import { type CronRetryOn, resolveCronExecutionRetryHint } from "../retry-hint.js";
import { createCronSourceIdentity } from "../source-schedule.js";
import {
  CRON_DELIVERY_REPAIR_REQUIRED_MESSAGE,
  hasCanonicalCronDeliveryMode,
} from "../store/delivery-codec.js";
import type {
  CronCompletionStatus,
  CronJob,
  CronDeliveryTrace,
  CronFailureNotificationDetail,
  CronResolvedDeliveryState,
  CronRunErrorClassification,
  CronRunStatus,
  CronTriggerEvalOutcome,
} from "../types.js";
import { retireRenewalAlert } from "./failure-alert-state.js";
import {
  DEFAULT_ERROR_BACKOFF_SCHEDULE_MS,
  errorBackoffMs,
  resolveNextRunAtMsOrDisable,
} from "./jobs-scheduling.js";
import type { CronJobPolicyContext, DeferredCronNotifications } from "./state.js";

const DEFAULT_MAX_TRANSIENT_RETRIES = 3;

type TransientCronRetryDecision = {
  retryable: boolean;
  consecutiveErrors: number;
  retryCategory?: CronRetryOn;
  backoffMs?: number;
  reason:
    | "transient retry"
    | "max retries exhausted"
    | "permanent error"
    | "aborted"
    | "possible side effects";
};

export function applyTriggerEvaluationState(
  job: CronJob,
  triggerEval: CronTriggerEvalOutcome,
  evaluatedAtMs: number,
  outcome: "quiet" | "run",
): void {
  // A failed check also reports fired=false. Only a quiet check or a firing
  // proves the condition recovered, independently of an unresolved agent run.
  if (outcome === "quiet" || triggerEval.fired) {
    const incident = job.state.failureAlertIncident;
    delete incident?.renewalOutcomes?.trigger;
    // The underlying agent can still be blocked. A late trigger rejection
    // must not post a reminder after the condition has recovered.
    if (incident?.renewalAlert?.scope === "trigger") {
      retireRenewalAlert(job);
    }
  }
  job.state.lastTriggerEvalAtMs = evaluatedAtMs;
  job.state.triggerEvalCount = (job.state.triggerEvalCount ?? 0) + 1;
  if (triggerEval.stateChanged) {
    job.state.triggerState = triggerEval.state;
  }
  if (triggerEval.fired) {
    job.state.lastTriggerFireAtMs = evaluatedAtMs;
  }
}

export function applyTriggerRunResult(
  job: CronJob,
  result: {
    completionStatus: CronCompletionStatus;
    endedAt: number;
    triggerEval?: CronTriggerEvalOutcome;
  },
  opts: { ownsOnceDisarm: boolean; triggerOwnership: "current" | "stale" },
): void {
  if (!result.triggerEval || opts.triggerOwnership === "stale") {
    return;
  }
  const once = job.trigger?.once === true;
  const succeeded = result.completionStatus === "succeeded";
  const persistedEval = succeeded
    ? result.triggerEval
    : { ...result.triggerEval, stateChanged: false, state: undefined };
  applyTriggerEvaluationState(job, persistedEval, result.endedAt, "run");
  if (opts.ownsOnceDisarm && result.triggerEval.fired && once && succeeded) {
    if (job.schedule.kind === "stream") {
      job.state.streamSourceIdentity = createCronSourceIdentity();
    }
    if (job.enabled) {
      job.state.oneShotEnded = true;
    }
    job.enabled = false;
    job.state.nextRunAtMs = undefined;
  }
}

export function resolveCronNextRunWithLowerBound(params: {
  state: CronJobPolicyContext;
  job: CronJob;
  naturalNext: number | undefined;
  lowerBoundMs: number;
  deferredNotifications: DeferredCronNotifications;
}): number | undefined {
  if (params.naturalNext === undefined) {
    params.state.deps.log.warn(
      {
        jobId: params.job.id,
        jobName: params.job.name,
      },
      "cron: next run unresolved; clearing schedule to avoid a refire loop",
    );
    return undefined;
  }
  return resolveNextRunAtMsOrDisable({
    state: params.state,
    job: params.job,
    candidate: Math.max(params.naturalNext, params.lowerBoundMs),
    deferredNotifications: params.deferredNotifications,
  });
}

export function holdsFailureNotificationForRetry(
  job: CronJob,
  result: { error?: string; failureNotificationDetail?: CronFailureNotificationDetail },
  category: CronRetryOn | undefined,
): boolean {
  if (result.failureNotificationDetail?.kind === "human-owner-unavailable") {
    return result.failureNotificationDetail.catalogUnavailable;
  }
  if (category === undefined || result.failureNotificationDetail?.kind === "script-failure") {
    return false;
  }
  return (
    category !== "timeout" ||
    (job.payload.kind !== "command" && !isCronTimeoutErrorText(result.error))
  );
}

export function resolveTransientCronRetryDecision(params: {
  error: string | undefined;
  errorClassification?: CronRunErrorClassification;
  lastErrorReason?: CronJob["state"]["lastErrorReason"];
  executionStarted?: boolean;
  hadPotentialSideEffects?: boolean;
  consecutiveErrors: number | undefined;
}): TransientCronRetryDecision {
  if (params.errorClassification?.kind === "aborted") {
    return {
      retryable: false,
      consecutiveErrors: params.consecutiveErrors ?? 0,
      reason: "aborted",
    };
  }
  if (
    params.errorClassification?.kind === "permanent" ||
    params.errorClassification?.kind === "missing-creator-channel"
  ) {
    return {
      retryable: false,
      consecutiveErrors: params.consecutiveErrors ?? 0,
      reason: "permanent error",
    };
  }
  if (params.hadPotentialSideEffects) {
    return {
      retryable: false,
      consecutiveErrors: params.consecutiveErrors ?? 0,
      reason: "possible side effects",
    };
  }
  const retryHint =
    params.errorClassification?.kind === "session-conflict" ||
    params.errorClassification?.kind === "transient-preflight"
      ? { retryable: params.executionStarted !== true, category: undefined }
      : resolveCronExecutionRetryHint({
          error: params.error,
          retryOn: undefined,
          classifiedReason:
            params.errorClassification?.kind === "reason"
              ? params.errorClassification.reason
              : params.lastErrorReason,
          executionStarted: params.executionStarted,
        });
  const consecutiveErrors = params.consecutiveErrors ?? 0;
  if (!retryHint.retryable) {
    return {
      retryable: false,
      consecutiveErrors,
      retryCategory: retryHint.category,
      reason: "permanent error",
    };
  }
  if (consecutiveErrors > DEFAULT_MAX_TRANSIENT_RETRIES) {
    return {
      retryable: false,
      consecutiveErrors,
      retryCategory: retryHint.category,
      reason: "max retries exhausted",
    };
  }
  return {
    retryable: true,
    consecutiveErrors,
    retryCategory: retryHint.category,
    backoffMs: errorBackoffMs(
      consecutiveErrors,
      DEFAULT_ERROR_BACKOFF_SCHEDULE_MS.slice(0, DEFAULT_MAX_TRANSIENT_RETRIES),
    ),
    reason: "transient retry",
  };
}

/**
 * A run's execution error only doubles as a delivery error when the run could
 * have dispatched; a run that reports it never attempted outbound delivery has
 * no delivery error of its own, so the execution error stays with the run.
 */
export function resolveDeliveryDiagnosticError(result: {
  deliveryError?: string;
  deliveryAttempted?: boolean;
  error?: string;
}): string | undefined {
  if (result.deliveryError !== undefined) {
    return result.deliveryError;
  }
  return result.deliveryAttempted === false ? undefined : result.error;
}

export function resolveDeliveryState(params: {
  job: CronJob;
  runStatus: CronRunStatus;
  delivery?: CronDeliveryTrace;
  delivered?: boolean;
  deliveryAttempted?: boolean;
  error?: string;
  deliverySuppressionReason?: CronResolvedDeliveryState["deliverySuppressionReason"];
}): CronResolvedDeliveryState {
  const noFailureNotification = { status: "not-requested" as const };
  const verifiedDelivery =
    params.delivered === true &&
    (params.runStatus !== "error" || params.delivery?.delivered === true);
  if (verifiedDelivery) {
    return {
      delivered: true,
      status: "delivered",
      failureNotification: noFailureNotification,
    };
  }
  if (!hasCanonicalCronDeliveryMode(params.job.delivery)) {
    return {
      status: "unknown",
      error: CRON_DELIVERY_REPAIR_REQUIRED_MESSAGE,
      failureNotification: noFailureNotification,
    };
  }
  const primaryDeliveryPlan = resolveCronDeliveryPlan(params.job);
  const primaryDeliveryRequested = primaryDeliveryPlan.requested;
  if (!primaryDeliveryRequested) {
    if (primaryDeliveryPlan.mode === "webhook" && params.deliveryAttempted === true) {
      return {
        delivered: false,
        status: "not-delivered",
        error: params.error,
        failureNotification: noFailureNotification,
      };
    }
    return {
      status: "not-requested",
      failureNotification: noFailureNotification,
    };
  }
  if (params.runStatus === "error") {
    if (params.delivered !== undefined) {
      return {
        delivered: false,
        status: "not-delivered",
        error: params.error,
        deliverySuppressionReason: params.deliverySuppressionReason,
        failureNotification: noFailureNotification,
      };
    }
    return { status: "unknown", failureNotification: noFailureNotification };
  }
  if (params.delivered === false) {
    return {
      delivered: false,
      status: "not-delivered",
      error: params.error,
      deliverySuppressionReason: params.deliverySuppressionReason,
      failureNotification: { status: "not-requested" },
    };
  }
  return { status: "unknown", failureNotification: { status: "not-requested" } };
}
