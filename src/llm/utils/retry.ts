import {
  ResponsesPersistentChainError,
  ResponsesPersistentCodeModeError,
  ResponsesPersistentDeadlineError,
  resolveResponsesOutputIdentityRetry,
  WEBSOCKET_NON_RETRYABLE_CLOSE_ERROR_CODE,
} from "@openclaw/ai/diagnostics";
import {
  isProviderRefusalAssistantError,
  REASONING_DISABLED_ERROR_CODE,
} from "@openclaw/llm-core/diagnostics";
import { TOOL_REPEAT_LIMIT_CODE } from "../../../packages/agent-core/src/tool-repeat-guard.js";
import { classifyFailoverSignal } from "../../agents/failover/classify.js";
import {
  extractFailoverHttpStatus,
  shouldRetryFailoverSignal,
} from "../../agents/failover/retry-evidence.js";
import { extractFailoverSignalDetails } from "../../agents/failover/signal-details.js";
import { isSessionTranscriptTurnMismatchErrorMessage } from "../../agents/sessions/transcript-turn-error.js";
import { isLocalStorageOutcomeError } from "../../infra/sqlite-error-diagnostics.js";
import {
  DEGENERATE_OUTPUT_ERROR_CODE,
  PROVIDER_FAILURE_WITH_OUTPUT_ERROR_CODE,
  REPETITIVE_OUTPUT_ERROR_CODE,
  PROVIDER_POST_DISPATCH_AMBIGUITY_ERROR_CODE,
  type AssistantHistoryMessage,
} from "../types.js";

const TERMINAL_ASSISTANT_ERROR_CODES = new Set([
  ResponsesPersistentChainError.code,
  ResponsesPersistentCodeModeError.code,
  ResponsesPersistentDeadlineError.code,
  REASONING_DISABLED_ERROR_CODE,
  TOOL_REPEAT_LIMIT_CODE,
  REPETITIVE_OUTPUT_ERROR_CODE,
  // Blank tool-call output is a model fault, not a transport one. Only the embedded
  // runner can continue it after proving earlier tool results are settled.
  DEGENERATE_OUTPUT_ERROR_CODE,
  PROVIDER_FAILURE_WITH_OUTPUT_ERROR_CODE,
  PROVIDER_POST_DISPATCH_AMBIGUITY_ERROR_CODE,
  WEBSOCKET_NON_RETRYABLE_CLOSE_ERROR_CODE,
]);

/**
 * Preserve structured terminal outcomes before text classification.
 * Replay must not duplicate output or override refusals and permanent transport failures.
 */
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

/** Classify transient provider/transport failures for session retries. */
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
  const errorMessage = message.errorMessage.trim();
  const status = extractFailoverHttpStatus(errorMessage);
  const signal = {
    message: errorMessage,
    provider: message.provider,
    code: message.errorCode,
    errorType: message.errorType,
    details: extractFailoverSignalDetails(message.errorBody),
    ...(status === undefined ? {} : { status }),
  };
  const classification = classifyFailoverSignal(signal);
  return shouldRetryFailoverSignal({ classification, signal });
}
