import { isOwnerAccessMissing, operatorRefusalHashInput } from "../gateway/operator-refusal.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";

const CRON_OPERATOR_SOURCE_REFUSAL_PREFIX =
  "The operator authority that created this automation was refused (device, access grant, role or definition changed); recreate it from an authenticated turn. Cause: ";

export class CronHostRefusalError extends Error {
  constructor(
    cause: unknown,
    readonly senderNotOwner = false,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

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

export function cronHostRefusal(error: unknown) {
  if (!(error instanceof CronHostRefusalError)) {
    throw error;
  }
  const recovery = isOwnerAccessMissing(error) ? ("schedule" as const) : undefined;
  return {
    status: "error" as const,
    error: error.message,
    executionStarted: false,
    ...(isOperatorAuthorityUnavailable(error)
      ? {
          errorClassification: { kind: "transient-preflight" as const },
          failureNotificationDetail: {
            kind: "human-owner-unavailable" as const,
            catalogUnavailable: true,
          },
        }
      : error.senderNotOwner
        ? { failureNotificationDetail: { kind: "sender-not-owner" as const } }
        : { errorClassification: { kind: "permanent" as const, recovery } }),
  };
}
