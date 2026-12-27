import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { normalizeRoleForGrouping } from "../../lib/chat/message-normalizer.ts";
import type { ChatDisplayFacts } from "../../lib/chat/row-display-facts.ts";
import { nativeHistoryMessagePosition } from "./chat-history-pagination.ts";
import { persistedMessageEntryId } from "./chat-thread-item-identity.ts";

export const isOversized = (row: unknown) =>
  asNullableRecord(asNullableRecord(row)?.["__openclaw"])?.reason === "oversized";

const recovered = Symbol("recoveredPart");
export const recoveredPart = (value: unknown) => ({
  ...asNullableRecord(value),
  [recovered]: true,
});
export const isRecoveredPart = (value: unknown) =>
  typeof value === "object" && value !== null && recovered in value;

export function savedReplyIdentity(message: unknown) {
  const row = asNullableRecord(message);
  const meta = asNullableRecord(row?.["__openclaw"]);
  const position = nativeHistoryMessagePosition(message);
  return row?.role === "assistant" &&
    position &&
    typeof meta?.id === "string" &&
    typeof meta.seq === "number"
    ? JSON.stringify([meta.id, meta.seq, position.source, position.rawSeq])
    : undefined;
}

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
  let state = live?.status === "loaded" ? live : (retained ?? live);
  const rows = state?.status === "loaded" && state.message;
  if (Array.isArray(rows)) {
    const id = savedReplyIdentity(message);
    if (!id || rows.length < 2 || rows.some((row) => savedReplyIdentity(row) !== id)) {
      state = undefined;
    }
  }
  return messageId && (options.canFetchFullMessage || retained) ? { messageId, state } : undefined;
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
    (metadata?.boundedTail === true &&
      metadata.reason === "oversized" &&
      role === "user" &&
      metadata.id === messageId &&
      persistedMessageEntryId(message) === messageId) ||
    messageId?.startsWith(CHAT_PENDING_INPUT_MESSAGE_PREFIX)) &&
    !record?.openclawMessageToolMirror &&
    metadata?.truncated === true
    ? messageId
    : undefined;
}
