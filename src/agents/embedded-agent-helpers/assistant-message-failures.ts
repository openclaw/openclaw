import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import type { AssistantHistoryMessage } from "../../llm/types.js";
import { isTerminalAssistantError } from "../../llm/utils/retry.js";
import { extractErrorHttpStatus } from "../../shared/assistant-error-format.js";
import { failoverReasonFromClassification } from "../failover/classification-rules.js";
import {
  classifyFailoverSignal,
  isAuthErrorMessage,
  isBillingErrorMessage,
  isRateLimitErrorMessage,
} from "../failover/classify.js";
import type { PreparedProviderFailoverOwner } from "../failover/provider-patterns.js";
import { resolveRetryAfterMs } from "../failover/retry-evidence.js";
import { extractFailoverSignalDetails } from "../failover/signal-details.js";
import type { FailoverReason, FailoverSignal } from "../failover/signal.js";
export function buildAssistantFailoverSignal(
  msg: AssistantHistoryMessage,
  opts?: { provider?: string; nowMs?: number },
): FailoverSignal {
  const textRetryAfterMs = resolveRetryAfterMs(msg.errorMessage, opts?.nowMs, msg.errorBody);
  const retryAfterMs =
    msg.retryAfterMs === null
      ? Infinity
      : msg.retryAfterMs === undefined
        ? textRetryAfterMs
        : Math.max(msg.retryAfterMs, textRetryAfterMs ?? 0);
  return {
    status: extractErrorHttpStatus(msg.errorMessage?.trim() ?? "")?.code,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    code: msg.errorCode,
    errorType: msg.errorType,
    message: msg.errorMessage?.trim() || undefined,
    provider: opts?.provider ?? msg.provider,
    details: extractFailoverSignalDetails(msg.errorBody),
  };
}
export function classifyAssistantFailoverReason(
  msg: AssistantHistoryMessage | undefined,
  opts?: { provider?: string; providerOwner?: PreparedProviderFailoverOwner | null },
): FailoverReason | null {
  return resolveAssistantFailoverFacts(msg, opts)?.reason ?? null;
}

export function resolveAssistantFailoverFacts(
  msg: AssistantHistoryMessage | undefined,
  opts?: { provider?: string; providerOwner?: PreparedProviderFailoverOwner | null },
) {
  if (!msg || msg.stopReason !== "error" || isTerminalAssistantError(msg)) {
    return undefined;
  }
  // Runtime preparation carries the resolved owner here so packaged runs do
  // not rediscover provider policy through a source-relative loader.
  const providerOwner = opts?.providerOwner;
  const nowMs = Date.now();
  const signal = buildAssistantFailoverSignal(msg, {
    provider: providerOwner?.id ?? opts?.provider,
    nowMs,
  });
  const reason = failoverReasonFromClassification(
    classifyFailoverSignal(signal, { providerPlugin: providerOwner }),
  );
  const retryAfterMs = signal.retryAfterMs;
  return {
    reason,
    status: signal.status,
    rateLimitResetAt:
      reason === "rate_limit" && retryAfterMs !== undefined && retryAfterMs > 0
        ? asDateTimestampMs(nowMs + retryAfterMs)
        : undefined,
  };
}
export function isRateLimitAssistantError(msg: AssistantHistoryMessage | undefined): boolean {
  return msg?.stopReason === "error" && isRateLimitErrorMessage(msg.errorMessage ?? "");
}
export function isBillingAssistantError(msg: AssistantHistoryMessage | undefined): boolean {
  return msg?.stopReason === "error" && isBillingErrorMessage(msg.errorMessage ?? "");
}
export function isAuthAssistantError(msg: AssistantHistoryMessage | undefined): boolean {
  return msg?.stopReason === "error" && isAuthErrorMessage(msg.errorMessage ?? "");
}
export function isFailoverAssistantError(msg: AssistantHistoryMessage | undefined): boolean {
  return classifyAssistantFailoverReason(msg) !== null;
}
