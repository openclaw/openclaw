import { OperatorRefusalError, operatorRefusalText } from "../gateway/operator-refusal.js";
import { createCronRunDiagnosticsFromError } from "./run-diagnostics.js";
import type { CronStoredJob } from "./types.js";

export class CronOperatorSourceError extends Error {
  constructor(cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      cause instanceof OperatorRefusalError && cause.refusal === "automation-host-sandbox-required"
        ? reason
        : `The operator authority that created this automation was refused (device, access grant, role or definition changed); recreate it from an authenticated turn. Cause: ${reason}`,
      { cause },
    );
  }
}

/** A refused operator source ends the job's runs for good; any other error keeps propagating. */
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
