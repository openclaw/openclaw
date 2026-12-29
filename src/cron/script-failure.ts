import type {
  CronFailureNotificationDetail,
  CronRunErrorClassification,
  CronScriptFailure,
  CronTriggerFailureCode,
} from "./types.js";

type CronScriptFailureSource = Extract<
  CronFailureNotificationDetail,
  { kind: "script-failure" }
>["source"];

export function formatCronScriptFailure(
  source: CronScriptFailureSource,
  code: CronTriggerFailureCode,
  error: string,
): string {
  const label = source === "trigger" ? "cron trigger evaluation" : "cron script payload";
  return `${label} failed (${code}): ${error}`;
}

function classifyCronScriptFailure(
  code: CronTriggerFailureCode,
): CronRunErrorClassification | undefined {
  if (code === "timeout") {
    return { kind: "reason", reason: "timeout" };
  }
  if (code === "runtime_unavailable") {
    return { kind: "reason", reason: "server_error" };
  }
  if (code === "aborted") {
    return { kind: "aborted" };
  }
  return undefined;
}

export function cronScriptFailureOutcome(
  source: CronScriptFailureSource,
  failure: CronScriptFailure,
) {
  if (failure.errorClassification) {
    return {
      status: "error" as const,
      error: failure.error,
      errorClassification: failure.errorClassification,
      failureNotificationDetail: { ...failure.errorClassification, source },
      executionStarted: false,
      delivered: false,
      deliveryAttempted: false,
    };
  }
  return {
    status: "error" as const,
    error: formatCronScriptFailure(source, failure.code, failure.error),
    ...cronScriptFailureMetadata(source, failure.code),
  };
}

export function cronScriptFailureMetadata(
  source: CronScriptFailureSource,
  code: CronTriggerFailureCode,
) {
  const errorClassification = classifyCronScriptFailure(code);
  return {
    ...(errorClassification ? { errorClassification } : {}),
    failureNotificationDetail: { kind: "script-failure" as const, source, code },
  };
}
