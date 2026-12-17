import { withoutAnthropicProgressUpdateSignature } from "@openclaw/ai/internal/anthropic";
import { parseDateFirstTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentMessage } from "../runtime/index.js";
import { isThinkingLikeBlock } from "../thinking-block.js";
import { isAssistantMessageWithContent } from "../thinking-signatures.js";

type AssistantContentBlock = Extract<AgentMessage, { role: "assistant" }>["content"][number];

const OMITTED_ASSISTANT_REASONING_TEXT = "[assistant reasoning omitted]";

function isToolCallBlock(block: AssistantContentBlock): boolean {
  const type = asOptionalObjectRecord(block)?.type;
  return type === "toolCall" || type === "tool_use" || type === "function_call";
}

function transformThinkingReplay(
  messages: AgentMessage[],
  operation: "invalid-signatures" | "drop-thinking" | "drop-reasoning" | "strip-all",
  preserveLatestAssistant = true,
): AgentMessage[] {
  const latestAssistant = messages.findLastIndex(isAssistantMessageWithContent);
  let preserved =
    operation === "drop-thinking" || (operation === "invalid-signatures" && preserveLatestAssistant)
      ? latestAssistant
      : -1;
  if (operation === "drop-reasoning") {
    preserved = findCurrentThinkingToolTurn(messages);
  }
  let touched = false;
  const result = messages.map((message, index) => {
    if (!isAssistantMessageWithContent(message) || index === preserved) {
      return message;
    }
    const next = withoutThinking(message, operation === "invalid-signatures");
    touched ||= next !== message;
    return next;
  });
  return touched ? result : messages;
}

function withoutThinking(
  message: Extract<AgentMessage, { role: "assistant" }>,
  keepSigned: boolean,
): AgentMessage {
  const filtered: AssistantContentBlock[] = [];
  let changed = false;
  for (const block of message.content) {
    if (isThinkingLikeBlock(block) && !(keepSigned && hasReplayableThinkingSignature(block))) {
      changed = true;
      continue;
    }
    const next =
      keepSigned || block.type !== "text" ? block : withoutAnthropicProgressUpdateSignature(block);
    filtered.push(next);
    changed ||= next !== block;
  }
  return changed
    ? {
        ...message,
        content:
          filtered.length > 0
            ? filtered
            : [{ type: "text", text: OMITTED_ASSISTANT_REASONING_TEXT }],
      }
    : message;
}

function findCurrentThinkingToolTurn(messages: readonly AgentMessage[]): number {
  const latestUser = messages.findLastIndex((message) => message?.role === "user");
  const index = messages.findIndex(
    (message, candidate) => candidate > latestUser && message?.role === "assistant",
  );
  const message = messages[index];
  return message &&
    isAssistantMessageWithContent(message) &&
    message.content.some(isToolCallBlock) &&
    messages.some((next, candidate) => candidate > index && next?.role === "toolResult")
    ? index
    : -1;
}

function hasReplayableThinkingSignature(block: AssistantContentBlock): boolean {
  const record = asOptionalObjectRecord(block);
  if (!record) {
    return false;
  }
  const candidates =
    record.type === "redacted_thinking"
      ? [record.data, record.signature, record.thinkingSignature, record.thought_signature]
      : [record.signature, record.thinkingSignature, record.thought_signature];
  return candidates.some(
    (signature) => typeof signature === "string" && signature.trim().length > 0,
  );
}

export function stripInvalidThinkingSignatures(
  messages: AgentMessage[],
  options: { preserveLatestAssistant?: boolean } = {},
): AgentMessage[] {
  return transformThinkingReplay(
    messages,
    "invalid-signatures",
    options.preserveLatestAssistant ?? true,
  );
}

export function dropThinkingBlocks(messages: AgentMessage[]): AgentMessage[] {
  return transformThinkingReplay(messages, "drop-thinking");
}

export function shouldPreserveLatestAssistantThinking(messages: AgentMessage[]): boolean {
  const latest = messages.findLastIndex(isAssistantMessageWithContent);
  return (
    latest >= 0 &&
    (latest === messages.length - 1 || latest === findCurrentThinkingToolTurn(messages))
  );
}

export function dropStaleThinking(
  messages: AgentMessage[],
  options?: { preserveSigned?: boolean },
): AgentMessage[] {
  let latestCompaction: number | undefined;
  for (const message of messages) {
    const at =
      message?.role === "compactionSummary"
        ? parseDateFirstTimestampMs(message.timestamp)
        : undefined;
    if (at !== undefined && (latestCompaction === undefined || at > latestCompaction)) {
      latestCompaction = at;
    }
  }
  if (latestCompaction === undefined) {
    return messages;
  }
  const compactedAt = latestCompaction;
  const keepSigned = options?.preserveSigned === true;
  let touched = false;
  const result = messages.map((message) => {
    if (!isAssistantMessageWithContent(message)) {
      return message;
    }
    const at = parseDateFirstTimestampMs(message.timestamp);
    if (at === undefined || at >= compactedAt) {
      return message;
    }
    const next = withoutThinking(message, keepSigned);
    touched ||= next !== message;
    return next;
  });
  return touched ? result : messages;
}

export function stripThinkingBlocksFromMessage(message: AgentMessage): AgentMessage {
  return transformThinkingReplay([message], "strip-all")[0]!;
}

export function stripAllThinkingBlocks(messages: AgentMessage[]): AgentMessage[] {
  return transformThinkingReplay(messages, "strip-all");
}

export function dropReasoningFromHistory(messages: AgentMessage[]): AgentMessage[] {
  return transformThinkingReplay(messages, "drop-reasoning");
}
