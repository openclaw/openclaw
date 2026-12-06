/** Effect-free replay transforms shared by the host and transcript preparation worker. */
import { readAnthropicProgressUpdateSignature } from "@openclaw/ai/internal/anthropic";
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

type ThinkingReplayAdapter<T, B> = {
  role(message: T): string | undefined;
  content(message: T): readonly B[] | undefined;
  thinking(block: B): boolean;
  signature(block: B): boolean;
  toolCall(block: B): boolean;
  withoutThinkingSignature(block: B): B;
  replace(message: T, content: B[], placeholder: string): T;
};

function transformThinkingReplay<T, B>(
  messages: T[],
  adapter: ThinkingReplayAdapter<T, B>,
  operation: "invalid-signatures" | "drop-thinking" | "drop-reasoning" | "strip-all",
  preserveLatestAssistant = true,
): T[] {
  const isAssistant = (message: T) =>
    adapter.role(message) === "assistant" && adapter.content(message) !== undefined;
  const latestAssistant = messages.findLastIndex(isAssistant);
  let preserved =
    operation === "drop-thinking" || (operation === "invalid-signatures" && preserveLatestAssistant)
      ? latestAssistant
      : -1;
  if (operation === "drop-reasoning") {
    preserved = findCurrentThinkingToolTurn(messages, adapter);
  }
  let touched = false;
  const result = messages.map((message, index) => {
    if (!isAssistant(message) || index === preserved) {
      return message;
    }
    const next = withoutThinking(message, adapter, operation === "invalid-signatures");
    touched ||= next !== message;
    return next;
  });
  return touched ? result : messages;
}

function withoutThinking<T, B>(
  message: T,
  adapter: ThinkingReplayAdapter<T, B>,
  keepSigned: boolean,
): T {
  const content = adapter.content(message)!;
  const filtered: B[] = [];
  let changed = false;
  for (const block of content) {
    if (adapter.thinking(block) && !(keepSigned && adapter.signature(block))) {
      changed = true;
      continue;
    }
    const next = keepSigned ? block : adapter.withoutThinkingSignature(block);
    filtered.push(next);
    changed ||= next !== block;
  }
  return changed ? adapter.replace(message, filtered, OMITTED_ASSISTANT_REASONING_TEXT) : message;
}

/**
 * Drop thinking from assistant turns generated before the latest compaction. Their signatures
 * bind the replaced prompt prefix, so every request replays those turns without thinking,
 * including the in-flight tool turn; a turn's replay never changes after it was sent.
 */
function dropStaleThinkingWithAdapter<T, B>(
  messages: T[],
  adapter: ThinkingReplayAdapter<T, B>,
  timestamp: (message: T) => number | undefined,
): T[] {
  let latestCompaction: number | undefined;
  for (const message of messages) {
    const at = adapter.role(message) === "compactionSummary" ? timestamp(message) : undefined;
    if (at !== undefined && (latestCompaction === undefined || at > latestCompaction)) {
      latestCompaction = at;
    }
  }
  if (latestCompaction === undefined) {
    return messages;
  }
  const compactedAt = latestCompaction;
  let touched = false;
  const result = messages.map((message) => {
    if (adapter.role(message) !== "assistant" || adapter.content(message) === undefined) {
      return message;
    }
    const at = timestamp(message);
    if (at === undefined || at >= compactedAt) {
      return message;
    }
    const next = withoutThinking(message, adapter, false);
    touched ||= next !== message;
    return next;
  });
  return touched ? result : messages;
}

function findCurrentThinkingToolTurn<T, B>(
  messages: readonly T[],
  adapter: ThinkingReplayAdapter<T, B>,
): number {
  const latestUser = messages.findLastIndex((message) => adapter.role(message) === "user");
  const index = messages.findIndex(
    (message, candidate) => candidate > latestUser && adapter.role(message) === "assistant",
  );
  const message = messages[index];
  return message &&
    adapter.content(message)?.some((block) => adapter.toolCall(block)) &&
    messages.some((next, candidate) => candidate > index && adapter.role(next) === "toolResult")
    ? index
    : -1;
}

const thinkingArrayAdapter: ThinkingReplayAdapter<AgentMessage, AssistantContentBlock> = {
  role: (message) => message?.role,
  content: (message) => (isAssistantMessageWithContent(message) ? message.content : undefined),
  thinking: isThinkingLikeBlock,
  signature: hasReplayableThinkingSignature,
  toolCall: isToolCallBlock,
  withoutThinkingSignature: (block) => {
    if (block.type !== "text" || !readAnthropicProgressUpdateSignature(block.textSignature)) {
      return block;
    }
    const { textSignature: _signature, ...text } = block;
    return text;
  },
  replace: (message, content, placeholder) =>
    message.role === "assistant"
      ? {
          ...message,
          content: content.length > 0 ? content : [{ type: "text", text: placeholder }],
        }
      : message,
};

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

/**
 * Providers decide opaque signature validity; only missing or blank signatures are stripped.
 * Preserve the latest assistant turn for provider recovery unless the caller appends a user turn.
 */
export function stripInvalidThinkingSignatures(
  messages: AgentMessage[],
  options: { preserveLatestAssistant?: boolean } = {},
): AgentMessage[] {
  return transformThinkingReplay(
    messages,
    thinkingArrayAdapter,
    "invalid-signatures",
    options.preserveLatestAssistant ?? true,
  );
}

/** Keep the latest assistant thinking; historical empty turns receive an omission marker. */
export function dropThinkingBlocks(messages: AgentMessage[]): AgentMessage[] {
  return transformThinkingReplay(messages, thinkingArrayAdapter, "drop-thinking");
}

export function shouldPreserveLatestAssistantThinking(messages: AgentMessage[]): boolean {
  const latest = messages.findLastIndex(isAssistantMessageWithContent);
  return (
    latest >= 0 &&
    (latest === messages.length - 1 ||
      latest === findCurrentThinkingToolTurn(messages, thinkingArrayAdapter))
  );
}

export function dropStaleThinking(messages: AgentMessage[]): AgentMessage[] {
  return dropStaleThinkingWithAdapter(messages, thinkingArrayAdapter, (message) =>
    parseDateFirstTimestampMs(message.timestamp),
  );
}

export function stripThinkingBlocksFromMessage(message: AgentMessage): AgentMessage {
  return transformThinkingReplay([message], thinkingArrayAdapter, "strip-all")[0]!;
}

export function stripAllThinkingBlocks(messages: AgentMessage[]): AgentMessage[] {
  return transformThinkingReplay(messages, thinkingArrayAdapter, "strip-all");
}

export function dropReasoningFromHistory(messages: AgentMessage[]): AgentMessage[] {
  return transformThinkingReplay(messages, thinkingArrayAdapter, "drop-reasoning");
}
