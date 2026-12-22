import {
  resolveResponsesOutputIdentityRetry,
  WEBSOCKET_NON_RETRYABLE_CLOSE_ERROR_CODE,
} from "@openclaw/ai/diagnostics";
import { isProviderRefusalAssistantError } from "@openclaw/llm-core/diagnostics";
import { TOOL_REPEAT_LIMIT_CODE } from "../../../packages/agent-core/src/tool-repeat-guard.js";
import { classifyFailoverSignal } from "../../agents/failover/classify.js";
import {
  extractFailoverHttpStatus,
  shouldRetryFailoverSignal,
} from "../../agents/failover/retry-evidence.js";
import { isSessionTranscriptTurnMismatchErrorMessage } from "../../agents/sessions/transcript-turn-error.js";
import { isLocalStorageOutcomeError } from "../../infra/sqlite-error-diagnostics.js";
import { PROVIDER_CYBER_POLICY_ERROR_CODE } from "../../shared/assistant-error-format.js";
import {
  PROVIDER_FAILURE_WITH_OUTPUT_ERROR_CODE,
  REPETITIVE_OUTPUT_ERROR_CODE,
  PROVIDER_POST_DISPATCH_AMBIGUITY_ERROR_CODE,
  type AssistantMessage,
} from "../types.js";

const TERMINAL_ASSISTANT_ERROR_CODES = new Set([
  "persistent_chain_lost",
  TOOL_REPEAT_LIMIT_CODE,
  REPETITIVE_OUTPUT_ERROR_CODE,
  PROVIDER_FAILURE_WITH_OUTPUT_ERROR_CODE,
  PROVIDER_POST_DISPATCH_AMBIGUITY_ERROR_CODE,
  WEBSOCKET_NON_RETRYABLE_CLOSE_ERROR_CODE,
  PROVIDER_CYBER_POLICY_ERROR_CODE,
]);

/**
 * Preserve structured terminal outcomes before text classification.
 * Replay must not duplicate output or override refusals and permanent transport failures.
 */
export function isTerminalAssistantError(
  message:
    | (Pick<AssistantMessage, "diagnostics" | "errorCode"> &
        Partial<
          Pick<
            AssistantMessage,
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
export function isRetryableAssistantError(message: AssistantMessage): boolean {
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
    ...(status === undefined ? {} : { status }),
  };
  const classification = classifyFailoverSignal(signal);
  return shouldRetryFailoverSignal({ classification, signal });
}
