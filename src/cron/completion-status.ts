import { normalizeOptionalString } from "@openclaw/normalization-core";
import { flattenMarkdownToPlainText } from "@openclaw/normalization-core/markdown-plain-text";
import { stripHeartbeatToken } from "../auto-reply/heartbeat.js";
import type { NormalizeReplySkipReason } from "../auto-reply/reply/normalize-reply-skip-reason.js";
import { isSilentReplyText } from "../auto-reply/tokens.js";

export function normalizeCronCompletionText(value: unknown): string | undefined {
  const text = normalizeOptionalString(value);
  if (!text) {
    return undefined;
  }
  const plain = flattenMarkdownToPlainText(text).trim();
  if (!plain || isSilentReplyText(text) || isSilentReplyText(plain)) {
    return undefined;
  }
  const plainStripped = stripHeartbeatToken(plain, { mode: "message" });
  if (plainStripped.shouldSkip) {
    return undefined;
  }
  const stripped = stripHeartbeatToken(text, { mode: "message" });
  if (stripped.shouldSkip) {
    return undefined;
  }
  return (
    (stripped.didStrip ? stripped.text : plainStripped.didStrip ? plainStripped.text : text) ||
    undefined
  );
}

type CronCompletionRunStatus = "ok" | "error" | "skipped";

type CronCompletionDeliveryStatus = "delivered" | "not-delivered" | "unknown" | "not-requested";

type CronCompletionJob = {
  delivery?: {
    bestEffort?: boolean;
  };
};

export type CronCompletionStatus = "succeeded" | "failed" | "unknown";

export function resolveCronCompletionStatus(params: {
  status?: CronCompletionRunStatus;
  delivered?: boolean;
  deliveryStatus?: CronCompletionDeliveryStatus;
  deliverySuppressionReason?: NormalizeReplySkipReason;
  requiredDelivery?: boolean;
}): CronCompletionStatus {
  if (params.status === "error" || params.status === "skipped") {
    return "failed";
  }
  if (params.status !== "ok") {
    return "unknown";
  }
  if (params.requiredDelivery === undefined) {
    return params.delivered === true ||
      params.deliveryStatus === "delivered" ||
      params.deliveryStatus === "not-requested"
      ? "succeeded"
      : "unknown";
  }
  if (
    !params.requiredDelivery ||
    params.deliveryStatus === "delivered" ||
    (params.deliveryStatus === "not-delivered" && params.deliverySuppressionReason !== undefined)
  ) {
    return "succeeded";
  }
  return params.deliveryStatus === "not-delivered" ? "failed" : "unknown";
}

export function resolveAdmittedCronCompletionStatus(
  job: CronCompletionJob,
  status: CronCompletionRunStatus,
  deliveryStatus: CronCompletionDeliveryStatus,
  deliverySuppressionReason?: NormalizeReplySkipReason,
): CronCompletionStatus {
  return resolveCronCompletionStatus({
    status,
    deliveryStatus,
    deliverySuppressionReason,
    requiredDelivery: job.delivery?.bestEffort !== true && deliveryStatus !== "not-requested",
  });
}
