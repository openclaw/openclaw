import type { AssistantMessage } from "../llm/types.js";
import { isTerminalAssistantError } from "../llm/utils/retry.js";
import {
  buildAssistantFailoverSignal,
  classifyAssistantFailoverReason,
} from "./embedded-agent-helpers/assistant-message-failures.js";
import { IsolatedCompletionError } from "./isolated-completion-error.js";
import { recordModelFallbackStop } from "./model-fallback-stop.js";
import type { UsageLike } from "./usage.js";

export type IsolatedCompletionResult = {
  truncated?: true;
  text: string;
  provider: string;
  model: string;
  owner: { kind: "cli" | "harness"; id: string };
  usage?: UsageLike;
  diagnosticUsage?: UsageLike;
};

export function requireIsolatedAssistantText(assistant: AssistantMessage): string {
  if (assistant.stopReason !== "stop" && assistant.stopReason !== "length") {
    const error = new IsolatedCompletionError(
      "output-rejected",
      assistant.errorMessage?.trim() ||
        `Isolated completion failed with stop reason ${assistant.stopReason}.`,
      (assistant.stopReason === "error" && !isTerminalAssistantError(assistant)) ||
        assistant.stopReason === "aborted"
        ? {
            cause: buildAssistantFailoverSignal(assistant),
            retryableRateLimit: resolveRetryableQuotaReason(assistant) === "rate_limit",
          }
        : undefined,
    );
    if (isTerminalAssistantError(assistant)) {
      recordModelFallbackStop(error);
    }
    throw error;
  }
  const textParts: string[] = [];
  for (const block of assistant.content) {
    if (block.type === "text") {
      textParts.push(block.text);
      continue;
    }
    if (block.type === "thinking") {
      continue;
    }
    throw new IsolatedCompletionError(
      "output-rejected",
      "Isolated completion returned a tool call; the result was rejected.",
    );
  }
  return textParts.join("").trim();
}

function resolveRetryableQuotaReason(
  assistant: AssistantMessage,
): "rate_limit" | "billing" | undefined {
  const reason = classifyAssistantFailoverReason(assistant);
  return (reason === "rate_limit" || reason === "billing") &&
    assistant.content.every((block) => block.type === "text" || block.type === "thinking")
    ? reason
    : undefined;
}

export function isRetryableIsolatedQuotaFailure(assistant: AssistantMessage): boolean {
  return resolveRetryableQuotaReason(assistant) !== undefined;
}

export function isRetryableIsolatedFailure(assistant: AssistantMessage): boolean {
  return (
    (assistant.stopReason === "error" || assistant.stopReason === "aborted") &&
    !isTerminalAssistantError(assistant) &&
    assistant.content.every((block) => block.type === "text" || block.type === "thinking")
  );
}
