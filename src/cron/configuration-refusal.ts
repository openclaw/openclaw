import {
  findErrorProperty,
  isFailoverError,
  readDirectErrorCode,
} from "../agents/failover/error.js";
import { isUnrecordedScheduledAccountRefusal } from "../agents/scheduled-unrecorded-account.js";
import {
  CRON_INFERENCE_ACCOUNT_RETIRED_CODE,
  isCronAccountRefusalBypassed,
} from "./inference-binding.js";
import type { CronRunErrorClassification, CronRunOutcome } from "./types.js";

/**
 * A retired primary account and an unavailable fallback model need an account repair, but only
 * a chain refused entirely by that account is permanently unable to run. Other failures keep
 * their own classification and retry policy.
 */
function classifyRetiredAccount(error: unknown): CronRunErrorClassification | undefined {
  const attempts = findErrorProperty(error, (candidate) =>
    isFailoverError(candidate) && candidate.attempts?.length ? candidate.attempts : undefined,
  );
  if (attempts) {
    if (attempts[0]?.code !== CRON_INFERENCE_ACCOUNT_RETIRED_CODE) {
      return undefined;
    }
    const fallbacks = attempts.filter(
      (attempt) => attempt.code !== CRON_INFERENCE_ACCOUNT_RETIRED_CODE,
    );
    if (!fallbacks.length) {
      return { kind: "permanent" };
    }
    return fallbacks.every((attempt) => attempt.reason === "model_not_found")
      ? { kind: "reason", reason: "auth_permanent" }
      : undefined;
  }
  const refusal = findErrorProperty(error, (candidate) =>
    readDirectErrorCode(candidate) === CRON_INFERENCE_ACCOUNT_RETIRED_CODE ? candidate : undefined,
  );
  return refusal !== undefined && !isCronAccountRefusalBypassed(refusal)
    ? { kind: "permanent" }
    : undefined;
}

/** Classifies deterministic setup refusals that no retry of the same job can change. */
export function resolveCronConfigurationRefusal(
  error: unknown,
): Required<Pick<CronRunOutcome, "errorClassification" | "failureNotificationDetail">> | undefined {
  if (isUnrecordedScheduledAccountRefusal(error)) {
    return {
      errorClassification: { kind: "permanent" },
      failureNotificationDetail: { kind: "inference-account-unrecorded" },
    };
  }
  const errorClassification = classifyRetiredAccount(error);
  return errorClassification
    ? {
        errorClassification,
        failureNotificationDetail: { kind: "inference-account-retired" },
      }
    : undefined;
}
