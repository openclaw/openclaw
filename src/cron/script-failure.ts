import type {
  CronFailureNotificationDetail,
  CronRunErrorClassification,
  CronTriggerFailureCode,
} from "./types.js";

export function formatCronTriggerFailure(code: CronTriggerFailureCode, error: string): string {
  return `cron trigger evaluation failed (${code}): ${error}`;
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
  source: Extract<CronFailureNotificationDetail, { kind: "script-failure" }>["source"],
  code: CronTriggerFailureCode,
) {
  const errorClassification = classifyCronScriptFailure(code);
  return {
    ...(errorClassification ? { errorClassification } : {}),
    failureNotificationDetail: { kind: "script-failure" as const, source, code },
  };
}
