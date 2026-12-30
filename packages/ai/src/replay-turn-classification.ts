import {
  REPETITIVE_OUTPUT_ERROR_CODE,
  type AssistantMessage,
  type Context,
} from "@openclaw/llm-core/types";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { visibleFinalText } from "../../markdown-core/src/final-tags.js";
import { leadingDeliveryDirectiveEnd } from "../../markdown-core/src/inline-reply-tags.js";
import { stripReasoningTagsFromMarkdown } from "../../markdown-core/src/reasoning-tags-batch.js";
import { isSilentReplyText } from "../../markdown-core/src/silent-reply.js";
import { readAnthropicProgressUpdateSignature } from "./providers/anthropic-progress-update.js";
import { parseOpenAIResponsesTextSignature } from "./utils/text-signature.js";

type AssistantTurnLike = {
  role?: unknown;
  stopReason?: unknown;
  errorCode?: unknown;
  content?: unknown;
};

export function restoreSplitResponses(messages: Context["messages"]): Context["messages"] {
  if (!messages.some((row) => row.role === "assistant" && row.openclawSplitAnswer === true)) {
    return messages;
  }
  const restored: Context["messages"] = [];
  for (const tail of messages) {
    if (
      tail.role !== "assistant" ||
      tail.openclawSplitAnswer !== true ||
      (tail.stopReason !== "stop" &&
        tail.stopReason !== "length" &&
        tail.stopReason !== "toolUse") ||
      !Array.isArray(tail.content) ||
      tail.content.some((block) => block.type === "toolCall")
    ) {
      restored.push(tail);
      continue;
    }
    const id = tail.turnId || tail.responseId;
    if (!id) {
      restored.push(tail);
      continue;
    }
    let start = restored.length;
    for (let i = start - 1; i >= 0; i--) {
      const row = restored[i];
      if (row?.role === "toolResult") {
        continue;
      }
      if (
        row?.role !== "assistant" ||
        row.stopReason !== "toolUse" ||
        row.provider !== tail.provider ||
        row.api !== tail.api ||
        row.model !== tail.model ||
        (row.turnId || row.responseId) !== id
      ) {
        break;
      }
      start = i;
    }
    if (start === restored.length) {
      restored.push(tail);
      continue;
    }
    const parts = restored.slice(start);
    const content = parts.flatMap((row) => (row.role === "assistant" ? row.content : []));
    const calls = new Set(
      content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])),
    );
    const results = parts.filter((row) => row.role === "toolResult");
    if (!calls.size || results.some((row) => !calls.has(row.toolCallId))) {
      restored.push(tail);
      continue;
    }
    restored.length = start;
    restored.push({ ...tail, content: content.concat(tail.content) });
    for (const result of results) {
      restored.push(result);
    }
  }
  return restored;
}

export function isUnphasedText(block: AssistantMessage["content"][number] | undefined): boolean {
  return block?.type === "text" && !parseOpenAIResponsesTextSignature(block.textSignature)?.phase;
}

export function hasUnphasedAnswerBesideCommentary(message: AssistantMessage): boolean {
  if (message.stopReason !== "stop" || message.endTurn === false) {
    return false;
  }
  let commentary = false;
  let answer = false;
  for (const block of message.content) {
    if (block.type === "toolCall") {
      return false;
    }
    if (block.type !== "text") {
      continue;
    }
    const phase = parseOpenAIResponsesTextSignature(block.textSignature)?.phase;
    if (phase === "final_answer") {
      return false;
    }
    if (phase === "commentary" || readAnthropicProgressUpdateSignature(block.textSignature)) {
      commentary = true;
    } else if (block.text.trim()) {
      answer = true;
    }
  }
  return commentary && answer;
}

export function finalAnswerPhaseAfterToolCalls(
  message: Pick<AssistantMessage, "content" | "stopReason" | "endTurn">,
  enforceFinalTag = false,
): "final_answer" | "unphased" | undefined {
  if (
    message.endTurn === false ||
    (message.stopReason !== "stop" && message.stopReason !== "toolUse")
  ) {
    return undefined;
  }
  const lastCall = message.content.findLastIndex((block) => block.type === "toolCall");
  let answer = "";
  let marked = false;
  for (const block of message.content.slice(lastCall + 1)) {
    if (block.type !== "text" || readAnthropicProgressUpdateSignature(block.textSignature)) {
      continue;
    }
    const phase = parseOpenAIResponsesTextSignature(block.textSignature)?.phase;
    if (phase === "commentary" || (marked && !phase)) {
      continue;
    }
    if (phase === "final_answer" && !marked) {
      answer = "";
      marked = true;
    }
    answer += block.text;
  }
  const text = answer.includes("<")
    ? stripReasoningTagsFromMarkdown(answer, { mode: "strict", scope: "all" })
    : answer;
  const hasMarkup = text.includes("<");
  const visible = hasMarkup ? visibleFinalText(text, enforceFinalTag) : text;
  const start = visible.includes("[[") ? leadingDeliveryDirectiveEnd(visible, undefined, true) : 0;
  const body = visible.slice(start).trim();
  if (!body || (enforceFinalTag && !hasMarkup && !isSilentReplyText(body))) {
    return undefined;
  }
  return marked ? "final_answer" : "unphased";
}

export function hasFinalAnswerAfterToolCalls(
  message: Pick<AssistantMessage, "content" | "stopReason" | "endTurn" | "openclawDelivery">,
  enforceFinalTag = false,
): boolean {
  return (
    finalAnswerPhaseAfterToolCalls(message, enforceFinalTag) !== undefined ||
    (message.endTurn !== false &&
      (message.stopReason === "stop" || message.stopReason === "toolUse") &&
      message.openclawDelivery?.mediaUrls?.some((url) => url.trim().length > 0) === true)
  );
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
