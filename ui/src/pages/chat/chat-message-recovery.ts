import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import {
  nativeHistoryMessageSourceId,
  readChatThreadMessageIdentity,
} from "../../lib/chat/history-message-identity.ts";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { isRealUserInput, normalizeRoleForGrouping } from "../../lib/chat/message-normalizer.ts";
import type { ChatDisplayFacts } from "../../lib/chat/row-display-facts.ts";
import { readTranscriptSenderIdentity } from "../../lib/chat/sender-identity.ts";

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
  const messageId = resolveCappedMessageId(message, role);
  const cached = messageId
    ? options.displayFacts?.forRow(messageId)?.read()?.facts?.recoveredMessage
    : undefined;
  const retained: AssistantMessageExpansionState | undefined =
    cached && cached.source === extractTextCached(message)
      ? {
          status: "loaded",
          markdown: extractTextCached(cached.message) ?? "",
          message: cached.message,
          revision: 0,
        }
      : undefined;
  const live = messageId ? options.getAssistantMessageExpansion?.(messageId) : undefined;
  return messageId && (options.canFetchFullMessage || retained)
    ? { messageId, state: live?.status === "loaded" ? live : (retained ?? live) }
    : undefined;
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

// Copy the text of one explicit native human turn, never the nearest user message.
export function resolveFailedInputId(
  messages: readonly unknown[],
  runId: string,
  userId: string,
): string | undefined {
  let found: string | undefined;
  for (const message of messages) {
    if (found && isRealUserInput(message)) {
      return undefined;
    }
    const identity = readChatThreadMessageIdentity(message);
    if (identity?.role !== "user" || (identity.runId !== runId && identity.sendId !== runId)) {
      continue;
    }
    const record = asNullableRecord(message);
    const meta = asNullableRecord(record?.["__openclaw"]);
    const sender = readTranscriptSenderIdentity(meta?.senderIdentity);
    const id = nativeHistoryMessageSourceId(message);
    const content = record?.content;
    const block =
      Array.isArray(content) && content.length === 1 ? asNullableRecord(content[0]) : null;
    const text =
      typeof content === "string" ? content : block?.type === "text" ? block.text : undefined;
    if (
      found ||
      !id ||
      id.startsWith(CHAT_PENDING_INPUT_MESSAGE_PREFIX) ||
      identity.runId !== runId ||
      identity.idempotencyKey !== `${runId}:user` ||
      identity.isImported ||
      !isRealUserInput(message) ||
      record?.excludeFromContext ||
      meta?.truncated ||
      record?.senderSession ||
      sender?.type !== "profile" ||
      sender.id !== userId ||
      typeof text !== "string" ||
      !text.trim() ||
      prepareChatMessageRender(message).displayMarkdown !== text
    ) {
      return undefined;
    }
    found = id;
  }
  return found;
}
