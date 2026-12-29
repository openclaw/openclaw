import { REPETITIVE_OUTPUT_ERROR_CODE, type AssistantMessage } from "@openclaw/llm-core/types";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { parseOpenAIResponsesTextSignature } from "./utils/text-signature.js";

type AssistantTurnLike = {
  role?: unknown;
  stopReason?: unknown;
  errorCode?: unknown;
  content?: unknown;
};

export function hasFinalAnswerAfterToolCalls(
  message: Pick<AssistantMessage, "content" | "stopReason" | "endTurn">,
): boolean {
  const completedToolUse = message.stopReason === "toolUse" && message.endTurn === true;
  if (!completedToolUse && (message.stopReason !== "stop" || message.endTurn === false)) {
    return false;
  }
  const lastCall = message.content.findLastIndex((block) => block.type === "toolCall");
  return message.content.some((block, index) => {
    if (index <= lastCall || block.type !== "text" || !block.text.trim()) {
      return false;
    }
    const phase = parseOpenAIResponsesTextSignature(block.textSignature)?.phase;
    return completedToolUse ? phase === "final_answer" : phase !== "commentary";
  });
}

export function hasOnlyAssistantReasoningContent(message: AssistantTurnLike): boolean {
  if (message.role !== "assistant") {
    return false;
  }
  const content = Array.isArray(message.content)
    ? message.content
    : message.content != null && typeof message.content === "object"
      ? [message.content]
      : [];
  let hasThinking = false;
  for (const block of content) {
    if (!block || typeof block !== "object") {
      return false;
    }
    if (!("type" in block)) {
      return false;
    }
    if (block.type === "thinking" || block.type === "redacted_thinking") {
      hasThinking = true;
      continue;
    }
    if (
      block.type === "text" &&
      "text" in block &&
      typeof block.text === "string" &&
      !block.text.trim()
    ) {
      continue;
    }
    return false;
  }
  return hasThinking;
}

export function isReasoningOnlyLengthAssistantTurn(message: AssistantTurnLike): boolean {
  return message.stopReason === "length" && hasOnlyAssistantReasoningContent(message);
}

export const STREAM_ERROR_FALLBACK_TEXT = "[assistant turn failed before producing content]";

export function isStreamErrorFallbackContent(content: unknown): boolean {
  if (content == null) {
    return true;
  }
  if (typeof content === "string") {
    return !content.trim() || content.trim() === STREAM_ERROR_FALLBACK_TEXT;
  }
  return (
    Array.isArray(content) &&
    content.every((value) => {
      const block = asOptionalRecord(value);
      return (
        block &&
        (block.type === "text" || block.type === "input_text" || block.type === "output_text") &&
        typeof block.text === "string" &&
        isStreamErrorFallbackContent(block.text)
      );
    })
  );
}

export const FAILED_ASSISTANT_REPLAY_TEXT =
  "[This turn failed before it completed. Do not redo its work without confirming with the user first.]";

export function resolveFailedAssistantReplay(
  message: AssistantTurnLike,
  options: { pairingAware: boolean },
): "keep" | "drop" | "marker" {
  if (
    message.role !== "assistant" ||
    (message.stopReason !== "error" && message.stopReason !== "aborted")
  ) {
    return "keep";
  }
  if (message.errorCode === REPETITIVE_OUTPUT_ERROR_CODE) {
    return "keep";
  }
  const content = Array.isArray(message.content) ? message.content : [];
  if (content.some((block) => asOptionalRecord(block)?.type === "toolCall")) {
    return options.pairingAware ? "keep" : "drop";
  }
  return content.some((block) => {
    const record = asOptionalRecord(block);
    return (
      record?.type === "text" &&
      typeof record.text === "string" &&
      !isStreamErrorFallbackContent(record.text)
    );
  })
    ? "marker"
    : "drop";
}
