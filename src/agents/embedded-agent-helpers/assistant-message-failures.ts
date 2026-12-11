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

function resolveAssistantRetryFloor(msg: AssistantHistoryMessage): number | undefined {
  const structured = msg.retryAfterMs;
  if (structured === null) {
    return Infinity;
  }
  if (msg.api === "openai-chatgpt-responses" && structured !== undefined) {
    return structured;
  }
  const fromText = resolveRetryAfterMs(msg.errorMessage, Date.now(), msg.errorBody);
  return structured === undefined ? fromText : Math.max(structured, fromText ?? 0);
}

export function buildAssistantFailoverSignal(
  msg: AssistantHistoryMessage,
  opts?: { provider?: string },
): FailoverSignal {
  const retryAfterMs = resolveAssistantRetryFloor(msg);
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
  if (!msg || msg.stopReason !== "error" || isTerminalAssistantError(msg)) {
    return null;
  }
  // Runtime preparation carries the resolved owner here so packaged runs do
  // not rediscover provider policy through a source-relative loader.
  const providerOwner = opts?.providerOwner;
  const classification = classifyFailoverSignal(
    buildAssistantFailoverSignal(msg, { provider: providerOwner?.id ?? opts?.provider }),
    { providerPlugin: providerOwner },
  );
  return failoverReasonFromClassification(classification);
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
