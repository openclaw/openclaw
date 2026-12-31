import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { extractTextCached, extractThinkingCached } from "../../lib/chat/message-extract.ts";
import { normalizeMessage, normalizeRoleForGrouping } from "../../lib/chat/message-normalizer.ts";
import { resolveMessageVisibleContent } from "../../lib/chat/message-visibility.ts";
import type { ChatDisplayFacts } from "../../lib/chat/row-display-facts.ts";
import { assistantMessageIsInterrupted } from "./chat-assistant-reply.ts";

export type AssistantMessageExpansionState =
  | { status: "loading"; revision: number }
  | { status: "error"; revision: number }
  | { status: "loaded"; markdown: string; message?: unknown; revision: number };

export type ChatMessageRecovery = {
  messages: ReadonlyMap<string, AssistantMessageExpansionState>;
  revision: number;
  agentId?: string;
  displayFacts?: ChatDisplayFacts;
  canFetchFullMessage?: boolean;
};

type ReasoningPartition = {
  messageId: string;
  source: string | null;
  part: "reasoning" | "visible";
};

const reasoningPartitions = new WeakMap<object, ReasoningPartition>();

function partitionReasoning(message: unknown) {
  const record = asNullableRecord(message);
  if (record?.role !== "assistant" || !Array.isArray(record.content)) {
    return null;
  }
  const reasoningBlocks: unknown[] = [];
  const visibleBlocks: unknown[] = [];
  for (const block of record.content) {
    if (asNullableRecord(block)?.type === "thinking") {
      reasoningBlocks.push(block);
    } else {
      visibleBlocks.push(block);
    }
  }
  if (reasoningBlocks.length === 0 || extractThinkingCached(record) === null) {
    return null;
  }
  const reasoning: Record<string, unknown> = { ...record, content: reasoningBlocks };
  delete reasoning.id;
  delete reasoning.messageId;
  delete reasoning.text;
  delete reasoning.phase;
  const metadata = asNullableRecord(record["__openclaw"]);
  if (metadata) {
    const rest = { ...metadata };
    delete rest.id;
    delete rest.messageId;
    delete rest.seq;
    delete rest.truncated;
    delete rest.mirrorOrigin;
    delete rest.runTerminal;
    delete rest.media;
    reasoning["__openclaw"] = rest;
  }
  const visible: Record<string, unknown> = { ...record, content: visibleBlocks };
  return { reasoning, visible };
}

function partitionRevealedReasoning(message: unknown, recovered: unknown) {
  const record = asNullableRecord(message);
  const full = asNullableRecord(recovered);
  if (
    !record ||
    !full ||
    !resolveCappedMessageId(record, "assistant") ||
    full.stopReason === "error" ||
    assistantMessageIsInterrupted(full)
  ) {
    return null;
  }
  const revealed = partitionReasoning(full);
  const reasoning =
    revealed && partitionReasoning({ ...record, content: revealed.reasoning.content });
  return reasoning ? { reasoning: reasoning.reasoning, visible: { ...record } } : null;
}

export function splitReasoningContent(
  message: unknown,
  recovered?: unknown,
): { reasoning: Record<string, unknown>; visible?: Record<string, unknown> } | null {
  const parts = partitionReasoning(message) ?? partitionRevealedReasoning(message, recovered);
  if (!parts) {
    return null;
  }
  const { reasoning, visible } = parts;
  const messageId = resolveCappedMessageId(message, "assistant");
  if (messageId) {
    const source = extractTextCached(message);
    for (const [part, copy] of [
      ["reasoning", reasoning],
      ["visible", visible],
    ] as const) {
      reasoningPartitions.set(copy, { messageId, source, part });
    }
  }
  return resolveMessageVisibleContent(visible, normalizeMessage(visible)) === "none"
    ? { reasoning }
    : { reasoning, visible };
}

function partitionRecoveredState(
  state: AssistantMessageExpansionState | undefined,
  part: ReasoningPartition["part"],
): AssistantMessageExpansionState | undefined {
  if (state?.status !== "loaded") {
    return state;
  }
  const message = partitionReasoning(state.message)?.[part];
  if (part === "visible") {
    return message ? { ...state, message } : state;
  }
  return message ? { ...state, markdown: "", message } : undefined;
}

export function resolveFullMessageRecovery(
  message: unknown,
  role: string,
  options: {
    canFetchFullMessage?: boolean;
    displayFacts?: ChatDisplayFacts;
    getAssistantMessageExpansion?: (
      messageId: string,
    ) => AssistantMessageExpansionState | undefined;
  },
) {
  const record = asNullableRecord(message);
  const partition = record ? reasoningPartitions.get(record) : undefined;
  const messageId = partition?.messageId ?? resolveCappedMessageId(message, role);
  const cached = messageId
    ? options.displayFacts?.forRow(messageId)?.read()?.facts?.recoveredMessage
    : undefined;
  const retained: AssistantMessageExpansionState | undefined =
    cached && cached.source === (partition ? partition.source : extractTextCached(message))
      ? {
          status: "loaded",
          markdown: extractTextCached(cached.message) ?? "",
          message: cached.message,
          revision: 0,
        }
      : undefined;
  const live = messageId ? options.getAssistantMessageExpansion?.(messageId) : undefined;
  if (!messageId || !(options.canFetchFullMessage || retained)) {
    return undefined;
  }
  const state = live?.status === "loaded" ? live : (retained ?? live);
  return {
    messageId,
    state: partition ? partitionRecoveredState(state, partition.part) : state,
  };
}

export function messageRecoveryKey(agentId: string | undefined, messageId: string): string {
  return JSON.stringify([agentId, messageId]);
}

export function resolveSourceMessageId(message: unknown): string | undefined {
  const record = asNullableRecord(message);
  const metadata = asNullableRecord(record?.["__openclaw"]);
  return typeof metadata?.id === "string"
    ? metadata.id
    : typeof record?.messageId === "string"
      ? record.messageId
      : undefined;
}

export function assistantOutcomeIsCapped(message: unknown): boolean {
  const record = asNullableRecord(message);
  return (
    record?.role === "assistant" &&
    Boolean(resolveCappedMessageId(record, "assistant")) &&
    asNullableRecord(record["__openclaw"])?.reason === "oversized" &&
    typeof record.stopReason !== "string" &&
    !assistantMessageIsInterrupted(record)
  );
}

export function resolveCappedMessageId(message: unknown, role: string): string | undefined {
  const record = asNullableRecord(message);
  const metadata = asNullableRecord(record?.["__openclaw"]);
  const messageId = resolveSourceMessageId(message);
  return (normalizeRoleForGrouping(role) === "assistant" ||
    messageId?.startsWith(CHAT_PENDING_INPUT_MESSAGE_PREFIX)) &&
    !record?.openclawMessageToolMirror &&
    metadata?.truncated === true
    ? messageId
    : undefined;
}
