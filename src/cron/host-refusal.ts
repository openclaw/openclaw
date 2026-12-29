import { operatorRefusalHashInput } from "../gateway/operator-refusal.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import type { CronJobExecutionResult } from "./types.js";

const CRON_OPERATOR_SOURCE_REFUSAL_PREFIX =
  "The operator authority that created this automation was refused (device, access grant, role or definition changed); recreate it from an authenticated turn. Cause: ";

export class CronHostRefusalError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

// Preserve the old hash preimage for both plain refusals and a refusal in this exact envelope.
export function cronRefusalHashInput(error: string | undefined): string | undefined {
  const text = error?.trim();
  if (!text?.startsWith(CRON_OPERATOR_SOURCE_REFUSAL_PREFIX)) {
    return operatorRefusalHashInput(text);
  }
  const reason = text.slice(CRON_OPERATOR_SOURCE_REFUSAL_PREFIX.length);
  if (reason !== reason.trimStart()) {
    return text;
  }
  const legacyReason = operatorRefusalHashInput(reason);
  return legacyReason === undefined || legacyReason === reason
    ? text
    : CRON_OPERATOR_SOURCE_REFUSAL_PREFIX + legacyReason;
}

export function cronHostRefusal(error: unknown): CronJobExecutionResult {
  if (!(error instanceof CronHostRefusalError)) {
    throw error;
  }
  return {
    status: "error",
    error: error.message,
    executionStarted: false,
    ...(isOperatorAuthorityUnavailable(error)
      ? {
          errorClassification: { kind: "transient-preflight" },
          failureNotificationDetail: { kind: "human-owner-unavailable", catalogUnavailable: true },
        }
      : { errorClassification: { kind: "permanent" } }),
  };
}
