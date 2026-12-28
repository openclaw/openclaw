import type {
  CronFailureNotificationDetail,
  CronRunErrorClassification,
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

export function cronScriptFailureMetadata(
  source: CronScriptFailureSource,
  code: CronTriggerFailureCode,
) {
  if (code === "creator_channel_missing") {
    return {
      executionStarted: false,
      delivered: false,
      deliveryAttempted: false,
      errorClassification: { kind: "permanent", recovery: "schedule" } as const,
      failureNotificationDetail: { kind: "creator-channel-missing" as const, source },
    };
  }
  const errorClassification = classifyCronScriptFailure(code);
  return {
    ...(errorClassification ? { errorClassification } : {}),
    failureNotificationDetail: { kind: "script-failure" as const, source, code },
  };
}
