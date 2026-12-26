import type {
  CronFailureNotificationDetail,
  CronRunErrorClassification,
  CronTriggerFailureCode,
} from "./types.js";

type CronScriptFailureSource = Extract<
  CronFailureNotificationDetail,
  { kind: "script-failure" }
>["source"];

export const EMPTY_GRANT_TOOLS_ALLOW_HINT =
  "\npayload.toolsAllow is empty, so no tools are available to the script.";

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
  const errorClassification = classifyCronScriptFailure(code);
  return {
    ...(errorClassification ? { errorClassification } : {}),
    failureNotificationDetail: { kind: "script-failure" as const, source, code },
  };
}
