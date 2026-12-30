import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import {
  copyProviderFailure,
  readProviderFailure,
} from "../../../packages/ai/src/utils/provider-failure.js";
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
import { serviceFailures } from "../failover/service-failures.generated.js";
import {
  extractFailoverClassificationDetails,
  classificationMessage,
} from "../failover/signal-details.js";
import type { FailoverReason, FailoverSignal } from "../failover/signal.js";
function retryMessage(msg: AssistantHistoryMessage) {
  return classificationMessage(msg, msg.errorMessage, msg.errorBody).message;
}
export function buildAssistantFailoverSignal(
  msg: AssistantHistoryMessage,
  opts?: { provider?: string; nowMs?: number },
): FailoverSignal {
  const prepared = msg.errorMessage ? readProviderFailure(msg, msg.errorMessage) : undefined;
  const textRetryAfterMs = prepared?.retryTimingResolved
    ? undefined
    : resolveRetryAfterMs(
        prepared?.retryBodyExcluded ? prepared.retryDiagnostic : retryMessage(msg),
        opts?.nowMs,
        prepared?.retryBodyExcluded ? undefined : msg.errorBody,
      );
  const retryAfterMs =
    msg.retryAfterMs === null
      ? Infinity
      : msg.retryAfterMs === undefined
        ? textRetryAfterMs
        : Math.max(msg.retryAfterMs, textRetryAfterMs ?? 0);
  const signal = {
    status: extractErrorHttpStatus(msg.errorMessage?.trim() ?? "")?.code,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    code: msg.errorCode,
    errorType: msg.errorType,
    message: msg.errorMessage?.trim() || undefined,
    provider: opts?.provider ?? msg.provider,
    ...extractFailoverClassificationDetails(msg.errorBody),
  };
  copyProviderFailure(signal, msg);
  return signal;
}
export function classifyAssistantFailoverReason(
  msg: AssistantHistoryMessage | undefined,
  opts?: { provider?: string; providerOwner?: PreparedProviderFailoverOwner | null },
): FailoverReason | null {
  return resolveAssistantFailoverFacts(msg, opts)?.reason ?? null;
}

function matchesServiceFailure(signal: FailoverSignal, errorBody: string | undefined): boolean {
  const rule = serviceFailures.find((candidate) => candidate.provider === signal.provider);
  if (
    !rule ||
    signal.status !== rule.status ||
    (signal.code !== undefined && signal.code !== rule.code) ||
    signal.errorType?.trim().toLowerCase() === rule.excludedErrorType
  ) {
    return false;
  }
  const body = signal.message?.match(rule.messageBody)?.[1];
  const detail = body ? safeParseJsonRecord(body)?.detail : undefined;
  const response = safeParseJsonRecord(errorBody ?? "");
  return (
    typeof detail === "string" &&
    response?.detail === detail &&
    (response?.param === undefined || response.param === null) &&
    rule.detail.test(detail)
  );
}

export function resolveAssistantFailoverFacts(
  msg: AssistantHistoryMessage | undefined,
  opts?: { provider?: string; providerOwner?: PreparedProviderFailoverOwner | null },
) {
  if (!msg || msg.stopReason !== "error" || isTerminalAssistantError(msg)) {
    return undefined;
  }
  const providerOwner = opts?.providerOwner;
  const nowMs = Date.now();
  const signal = buildAssistantFailoverSignal(msg, {
    provider: providerOwner?.id ?? opts?.provider,
    nowMs,
  });
  const classifiedReason = failoverReasonFromClassification(
    classifyFailoverSignal(signal, { providerPlugin: providerOwner }),
  );
  const reason =
    classifiedReason === "format" && matchesServiceFailure(signal, msg.errorBody)
      ? "server_error"
      : classifiedReason;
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
  return msg?.stopReason === "error" && isRateLimitErrorMessage(retryMessage(msg) ?? "");
}
export function isBillingAssistantError(msg: AssistantHistoryMessage | undefined): boolean {
  return msg?.stopReason === "error" && isBillingErrorMessage(msg.errorMessage ?? "");
}
export function isAuthAssistantError(msg: AssistantHistoryMessage | undefined): boolean {
  return msg?.stopReason === "error" && isAuthErrorMessage(msg.errorMessage ?? "");
}
export function isFailoverAssistantError(
  msg: AssistantHistoryMessage | undefined,
  opts?: { provider?: string; providerOwner?: PreparedProviderFailoverOwner | null },
): boolean {
  return classifyAssistantFailoverReason(msg, opts) !== null;
}
