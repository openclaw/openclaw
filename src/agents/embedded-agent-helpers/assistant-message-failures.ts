import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import type { AssistantMessage } from "../../llm/types.js";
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
  msg: AssistantMessage,
  opts?: { provider?: string },
): FailoverSignal {
  const textRetryAfterMs = resolveRetryAfterMs(msg.errorMessage, Date.now(), msg.errorBody);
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
function isNvidiaDegradedFunctionError(
  signal: FailoverSignal,
  errorBody: string | undefined,
): boolean {
  if (
    signal.provider !== "nvidia" ||
    signal.status !== 400 ||
    (signal.code !== undefined && signal.code !== "400") ||
    signal.errorType?.trim().toLowerCase() === "invalid_request_error"
  ) {
    return false;
  }
  const body = signal.message?.match(
    /^400(?::\s*|\s+)(\{[\s\S]*\})(?:; Retry-After: \S+ seconds)?$/,
  )?.[1];
  const detail = body ? safeParseJsonRecord(body)?.detail : undefined;
  const response = safeParseJsonRecord(errorBody ?? "");
  return (
    typeof detail === "string" &&
    response?.detail === detail &&
    (response?.param === undefined || response.param === null) &&
    /^Function id '[^']+': DEGRADED function cannot be invoked$/i.test(detail)
  );
}

export function classifyAssistantFailoverReason(
  msg: AssistantMessage | undefined,
  opts?: { provider?: string; providerOwner?: PreparedProviderFailoverOwner | null },
): FailoverReason | null {
  if (!msg || msg.stopReason !== "error" || isTerminalAssistantError(msg)) {
    return null;
  }
  // Runtime preparation carries the resolved owner here so packaged runs do
  // not rediscover provider policy through a source-relative loader.
  const providerOwner = opts?.providerOwner;
  const signal = buildAssistantFailoverSignal(msg, {
    provider: providerOwner?.id ?? opts?.provider,
  });
  const reason = failoverReasonFromClassification(
    classifyFailoverSignal(signal, { providerPlugin: providerOwner }),
  );
  return reason === "format" && isNvidiaDegradedFunctionError(signal, msg.errorBody)
    ? "server_error"
    : reason;
}
export function isRateLimitAssistantError(msg: AssistantMessage | undefined): boolean {
  return msg?.stopReason === "error" && isRateLimitErrorMessage(msg.errorMessage ?? "");
}
export function isBillingAssistantError(msg: AssistantMessage | undefined): boolean {
  return msg?.stopReason === "error" && isBillingErrorMessage(msg.errorMessage ?? "");
}
export function isAuthAssistantError(msg: AssistantMessage | undefined): boolean {
  return msg?.stopReason === "error" && isAuthErrorMessage(msg.errorMessage ?? "");
}
export function isFailoverAssistantError(
  msg: AssistantMessage | undefined,
  opts?: { provider?: string; providerOwner?: PreparedProviderFailoverOwner | null },
): boolean {
  return classifyAssistantFailoverReason(msg, opts) !== null;
}
