import { resolveCronDeliveryPlan } from "../delivery-plan.js";
import type { CronJob, CronRunErrorClassification, CronWebhookDeliveryOutcome } from "../types.js";
import type {
  CronExecutionSettlement,
  IsolatedAgentSetupTimeoutSignal,
} from "./timer-execution-timeout.js";
import type { executeJobCore } from "./timer-execution.js";

export type CronCoreRunOutcome = Awaited<ReturnType<typeof executeJobCore>> & {
  remainingTimeoutMs?: number;
  isolatedAgentSetupTimeout?: IsolatedAgentSetupTimeoutSignal;
  executionSettlement?: Promise<CronExecutionSettlement | void>;
  effectReported?: Promise<void>;
};
export function settledRestartSessionId(
  result: CronCoreRunOutcome,
  settled?: CronExecutionSettlement | void,
) {
  return result.interruptedByRestart &&
    result.sessionKey &&
    result.sessionKey === settled?.sessionKey &&
    settled.sessionId
    ? settled.sessionId
    : result.sessionId;
}

export type CronRunProgress = {
  deliveryMayHaveStarted?: true;
  completedCoreResult?: CronCoreRunOutcome;
  webhookDelivery?: CronWebhookDeliveryOutcome;
  settledDeliveryResult?: CronCoreRunOutcome;
};

export function withPrimaryWebhookTrace(params: {
  job: CronJob;
  result: CronCoreRunOutcome;
  outcome: CronWebhookDeliveryOutcome;
  error?: string;
  deliverySuppressionReason?: "empty";
}): CronCoreRunOutcome {
  const delivered =
    params.outcome.status === "unknown" ? undefined : params.outcome.status === "delivered";
  const error =
    params.outcome.status === "delivered"
      ? undefined
      : params.outcome.error && params.error && params.outcome.error !== params.error
        ? `${params.outcome.error}; ${params.error}`
        : (params.error ?? params.outcome.error);
  const plan = resolveCronDeliveryPlan(params.job);
  const intended = params.result.delivery?.intended ?? {
    to: plan.to,
    source: "explicit" as const,
  };
  return {
    ...params.result,
    deliveryState: {
      status: params.outcome.status,
      delivered,
      error,
      deliverySuppressionReason: params.deliverySuppressionReason,
      failureNotification: { status: "not-requested" },
    },
    delivered,
    deliverySuppressionReason: params.deliverySuppressionReason,
    deliveryAttempted: params.deliverySuppressionReason === undefined,
    deliveryError: error || undefined,
    delivery: {
      ...params.result.delivery,
      intended,
      delivered,
      resolved:
        delivered === undefined
          ? undefined
          : {
              to: plan.to,
              source: "explicit",
              ok: delivered,
              ...(error ? { error } : {}),
            },
    },
  };
}

export function withPrimaryWebhookInterruption(params: {
  job: CronJob;
  result: CronCoreRunOutcome;
  error: string;
  errorClassification?: CronRunErrorClassification;
  outcome?: CronWebhookDeliveryOutcome;
}): CronCoreRunOutcome {
  if (
    resolveCronDeliveryPlan(params.job).mode !== "webhook" ||
    params.result.triggerEval?.fired === false
  ) {
    return params.result;
  }
  const result = withPrimaryWebhookTrace({
    ...params,
    outcome: params.outcome ?? { status: "not-delivered" },
  });
  return result.status !== "error" &&
    params.outcome?.status !== "delivered" &&
    params.errorClassification
    ? { ...result, errorClassification: params.errorClassification }
    : result;
}

export function resolveInterruptedRunProgress(params: {
  progress: CronRunProgress;
  job: CronJob;
  error: string;
  errorClassification?: CronRunErrorClassification;
}): CronCoreRunOutcome | undefined {
  if (params.progress.settledDeliveryResult) {
    return params.progress.settledDeliveryResult;
  }
  if (params.progress.completedCoreResult) {
    return withPrimaryWebhookInterruption({
      job: params.job,
      result: params.progress.completedCoreResult,
      outcome: params.progress.webhookDelivery,
      error: params.error,
      errorClassification: params.errorClassification,
    });
  }
  return undefined;
}
