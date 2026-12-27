import {
  GatewaySecretChangedRefusal,
  OperatorRefusalError,
  automationRefusalGuidance,
  operatorRefusalHashInput,
  operatorRefusalText,
  readOperatorRefusalCause,
} from "../gateway/operator-refusal.js";
import { createCronRunDiagnosticsFromError } from "./run-diagnostics.js";
import type { CronStoredJob } from "./types.js";

const CRON_OPERATOR_SOURCE_REFUSAL_PREFIX =
  "The operator authority that created this automation was refused (device, access grant, role or definition changed); recreate it from an authenticated turn. Cause: ";

export function cronOperatorRecoveryGuidance(error: string | undefined) {
  const text = error?.trim().replace(/^Error: /u, "") ?? "";
  const refused = text.startsWith(CRON_OPERATOR_SOURCE_REFUSAL_PREFIX);
  const cause = readOperatorRefusalCause(
    refused ? text.slice(CRON_OPERATOR_SOURCE_REFUSAL_PREFIX.length) : text,
  );
  if (refused) {
    const guidance =
      cause && cause !== "sign-in-ended" ? automationRefusalGuidance(cause) : undefined;
    return [guidance, "Recreate this automation from an authenticated turn."]
      .filter(Boolean)
      .join("\n");
  }
  return cause ? automationRefusalGuidance(cause) : undefined;
}

export class CronOperatorSourceError extends Error {
  constructor(cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      cause instanceof GatewaySecretChangedRefusal
        ? operatorRefusalText("automation-gateway-secret-changed", "run this automation")
        : cause instanceof OperatorRefusalError &&
            cause.refusal === "automation-host-sandbox-required"
          ? reason
          : CRON_OPERATOR_SOURCE_REFUSAL_PREFIX + reason,
      { cause },
    );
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

export function cronOperatorSourceRefusal(
  error: unknown,
  job?: Pick<CronStoredJob, "requiresOperatorSource">,
) {
  if (!(error instanceof CronOperatorSourceError)) {
    throw error;
  }
  return {
    status: "error" as const,
    error: job?.requiresOperatorSource
      ? operatorRefusalText(
          error.cause instanceof OperatorRefusalError && error.cause.refusal === "sign-in-ended"
            ? "automation-script-sign-in-ended"
            : "automation-script-source-required",
          "run this script",
        )
      : error.message,
    ...(job?.requiresOperatorSource
      ? { diagnostics: createCronRunDiagnosticsFromError("cron-preflight", error) }
      : {}),
    errorClassification: { kind: "permanent" as const },
    executionStarted: false,
  };
}
