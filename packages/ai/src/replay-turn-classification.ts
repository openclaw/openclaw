import { REPETITIVE_OUTPUT_ERROR_CODE, type Context } from "@openclaw/llm-core/types";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
type AssistantTurnLike = {
  role?: unknown;
  stopReason?: unknown;
  errorCode?: unknown;
  content?: unknown;
};

export function restoreSavedSplitResponses(messages: Context["messages"]): Context["messages"] {
  return restoreSplitResponses(messages, true);
}

export function restoreSplitResponses(
  messages: Context["messages"],
  includeLegacyAsync = false,
): Context["messages"] {
  if (
    !messages.some(
      (row) =>
        row.role === "assistant" &&
        (row.openclawSplitAnswer === true ||
          (includeLegacyAsync &&
            row.stopReason === "toolUse" &&
            (row.turnId || row.responseId) &&
            Array.isArray(row.content) &&
            row.content.some((item) => item.type === "toolCall" && item.async))),
    )
  ) {
    return messages;
  }
  const restored: Context["messages"] = [];
  let unpairedStart = 0;
  let pending: Set<string> | undefined;
  for (const tail of messages) {
    if (tail.role === "toolResult") {
      restored.push(tail);
      if (pending?.delete(tail.toolCallId)) {
        unpairedStart = restored.length;
      }
      continue;
    }
    pending =
      tail.role === "assistant" && Array.isArray(tail.content)
        ? new Set(tail.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])))
        : undefined;
    if (tail.role === "assistant" && tail.openclawSplitAnswer && pending?.size) {
      let index = restored.length;
      while (index > unpairedStart) {
        const row = restored[index - 1];
        if (row?.role !== "toolResult" || !pending.delete(row.toolCallId)) {
          break;
        }
        index--;
      }
      if (index < restored.length) {
        const results = restored.splice(index);
        restored.push(tail, ...results);
        unpairedStart = restored.length;
        continue;
      }
    }
    if (
      tail.role !== "assistant" ||
      (!tail.openclawSplitAnswer && (!includeLegacyAsync || tail.stopReason !== "stop")) ||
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
    const tools = content.filter((block) => block.type === "toolCall");
    const calls = new Set(tools.map((block) => block.id));
    const results = parts.filter((row) => row.role === "toolResult");
    if (
      !calls.size ||
      results.some((row) => !calls.has(row.toolCallId)) ||
      (!tail.openclawSplitAnswer &&
        (tools.some((block) => !block.async) ||
          parts.some(
            (row) =>
              row.role === "assistant" &&
              row.responseId &&
              tail.responseId &&
              row.responseId !== tail.responseId,
          ) ||
          tools.length !== calls.size ||
          results.length !== calls.size ||
          new Set(results.map((row) => row.toolCallId)).size !== calls.size))
    ) {
      restored.push(tail);
      continue;
    }
    restored.length = start;
    const pendingSyncRound =
      tail.stopReason === "stop" &&
      tail.endTurn === false &&
      !tail.openclawToolTurnEnded &&
      content.some((item) => item.type === "toolCall" && !item.async);
    restored.push({
      ...tail,
      stopReason: pendingSyncRound ? "toolUse" : tail.stopReason,
      content: content.concat(tail.content),
    });
    for (const result of results) {
      restored.push(result);
    }
    unpairedStart = restored.length;
  }
  return restored;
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
