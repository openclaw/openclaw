import {
  resolveResponsesOutputIdentityRetry,
  WEBSOCKET_NON_RETRYABLE_CLOSE_ERROR_CODE,
} from "@openclaw/ai/diagnostics";
import {
  isProviderRefusalAssistantError,
  REASONING_DISABLED_ERROR_CODE,
} from "@openclaw/llm-core/diagnostics";
import { TOOL_REPEAT_LIMIT_CODE } from "../../../packages/agent-core/src/tool-repeat-guard.js";
import { copyProviderFailure } from "../../../packages/ai/src/utils/provider-failure.js";
import { classifyFailoverSignal } from "../../agents/failover/classify.js";
import {
  extractFailoverHttpStatus,
  shouldRetryFailoverSignal,
} from "../../agents/failover/retry-evidence.js";
import { extractFailoverClassificationDetails } from "../../agents/failover/signal-details.js";
import type { FailoverSignal } from "../../agents/failover/signal.js";
import { isSessionTranscriptTurnMismatchErrorMessage } from "../../agents/sessions/transcript-turn-error.js";
import { isLocalStorageOutcomeError } from "../../infra/sqlite-error-diagnostics.js";
import { PROVIDER_CYBER_POLICY_ERROR_CODE } from "../../shared/assistant-error-format.js";
import {
  DEGENERATE_OUTPUT_ERROR_CODE,
  PROVIDER_FAILURE_WITH_OUTPUT_ERROR_CODE,
  REPETITIVE_OUTPUT_ERROR_CODE,
  PROVIDER_POST_DISPATCH_AMBIGUITY_ERROR_CODE,
  type AssistantHistoryMessage,
} from "../types.js";

const TERMINAL_ASSISTANT_ERROR_CODES = new Set([
  REASONING_DISABLED_ERROR_CODE,
  TOOL_REPEAT_LIMIT_CODE,
  "persistent_chain_lost",
  REPETITIVE_OUTPUT_ERROR_CODE,
  DEGENERATE_OUTPUT_ERROR_CODE,
  PROVIDER_FAILURE_WITH_OUTPUT_ERROR_CODE,
  PROVIDER_POST_DISPATCH_AMBIGUITY_ERROR_CODE,
  WEBSOCKET_NON_RETRYABLE_CLOSE_ERROR_CODE,
  PROVIDER_CYBER_POLICY_ERROR_CODE,
]);

export function isTerminalAssistantError(
  message:
    | (Pick<AssistantHistoryMessage, "diagnostics" | "errorCode"> &
        Partial<
          Pick<
            AssistantHistoryMessage,
            "stopReason" | "errorBody" | "errorMessage" | "errorType" | "content"
          >
        >)
    | null
    | undefined,
): boolean {
  return (
    isLocalStorageOutcomeError(message) ||
    Boolean(message?.errorCode && TERMINAL_ASSISTANT_ERROR_CODES.has(message.errorCode)) ||
    (message?.stopReason === "error" &&
      isSessionTranscriptTurnMismatchErrorMessage(message.errorMessage)) ||
    (message != null && resolveResponsesOutputIdentityRetry(message) === "stop") ||
    isProviderRefusalAssistantError(message)
  );
}

export function isDroppedProviderConnection(
  message: AssistantHistoryMessage | null | undefined,
): boolean {
  return Boolean(
    message?.diagnostics?.some((diagnostic) => diagnostic.type === "provider_transport_failure") &&
    isRetryableAssistantError(message),
  );
}

export function isRetryableAssistantError(message: AssistantHistoryMessage): boolean {
  if (
    message.stopReason !== "error" ||
    !message.errorMessage ||
    isTerminalAssistantError(message)
  ) {
    return false;
  }
  if (resolveResponsesOutputIdentityRetry(message) === "retry") {
    return true;
  }
  const signal = buildAssistantRetrySignal(message);
  const classification = classifyFailoverSignal(signal);
  return shouldRetryFailoverSignal({ classification, signal });
}

export function buildAssistantRetrySignal(message: AssistantHistoryMessage): FailoverSignal {
  const text = message.errorMessage?.trim();
  const status = extractFailoverHttpStatus(text);
  const signal = {
    message: text,
    provider: message.provider,
    code: message.errorCode,
    errorType: message.errorType,
    retryAfterMs: message.retryAfterMs === null ? Infinity : message.retryAfterMs,
    ...extractFailoverClassificationDetails(message.errorBody),
    ...(status === undefined ? {} : { status }),
  };
  copyProviderFailure(signal, message);
  return signal;
}
