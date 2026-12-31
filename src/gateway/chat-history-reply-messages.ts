import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import type { ChatMessageGetResult } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ChatHistoryPageParams } from "../config/sessions/session-history-types.js";
import { jsonUtf8Bytes } from "../infra/json-utf8-bytes.js";
import {
  createCurrentUserProfileMessageProjector,
  projectChatDisplayMessage,
  type ChatDisplayProjectionOptions,
} from "./chat-display-projection.core.js";
import { projectForwardedMessages } from "./chat-display-projection.history.js";
import type {
  ReadSessionMessageByIdResult,
  SessionTranscriptMessageBatch,
  SessionTranscriptPageReader,
} from "./session-transcript-read.types.js";

export function projectReplyPreview(
  result: ReadSessionMessageByIdResult,
  batch: SessionTranscriptMessageBatch,
  readers: Pick<SessionTranscriptPageReader, "subagentCoordination">,
): ReadSessionMessageByIdResult {
  if (!batch.replyPreview || !result.message || result.oversized) {
    return result;
  }
  const projected = projectChatDisplayMessage(result.message, {
    maxChars: 500,
    includePluginSteering: batch.replyPreview.includePluginSteering,
    subagentCoordination: readers.subagentCoordination,
    resolveCronJobName: () => undefined,
  });
  if (!projected) {
    return { ...result, message: undefined };
  }
  const preview = { ...projected };
  delete preview.provider;
  delete preview.model;
  return jsonUtf8Bytes(preview) > 8 * 1024
    ? { ...result, oversized: true, message: undefined }
    : { ...result, message: structuredClone(preview) };
}

export async function projectChatHistoryWithReplies(
  messages: Record<string, unknown>[],
  project: (
    messages: Record<string, unknown>[],
  ) => Record<string, unknown>[] | Promise<Record<string, unknown>[]>,
): Promise<Record<string, unknown>[]> {
  const originals: Record<string, unknown>[] = [];
  const references = messages.map((message) => {
    const reply = asOptionalRecord(asOptionalRecord(message["__openclaw"])?.replyToMessage);
    const original = asOptionalRecord(reply?.message);
    return original ? { reply, index: originals.push(original) - 1 } : undefined;
  });
  const projected = await project([...messages, ...originals]);
  const result = projected.slice(0, messages.length);
  for (const [index, message] of result.entries()) {
    const reference = references[index];
    if (!reference) {
      continue;
    }
    const original = projected[messages.length + reference.index];
    result[index] = {
      ...message,
      __openclaw: {
        ...asOptionalRecord(message["__openclaw"]),
        replyToMessage:
          jsonUtf8Bytes(original) > 8 * 1024
            ? { ok: false, unavailableReason: "oversized" }
            : { ...reference.reply, message: original },
      },
    };
  }
  return result;
}

export function readChatHistoryReplyMessageId(message: unknown): string | undefined {
  const record = asOptionalRecord(message);
  return (
    normalizeOptionalString(asOptionalRecord(record?.["__openclaw"])?.replyToId) ??
    (record?.role === "assistant"
      ? normalizeOptionalString(asOptionalRecord(record.openclawDelivery)?.replyToId)
      : undefined)
  );
}

export async function attachChatHistoryReplyMessages(
  messages: unknown[],
  params: ChatHistoryPageParams,
  options: Pick<
    ChatDisplayProjectionOptions,
    "resolveCronJobName" | "resolveCurrentUserProfileDisplay"
  > & {
    readers: Pick<
      SessionTranscriptPageReader,
      "readSessionMessagesByIdsAsync" | "subagentCoordination"
    >;
    deferProfileDisplay?: boolean;
  },
): Promise<unknown[]> {
  if (!params.sessionId) {
    return messages;
  }
  const targets = new Set<string>();
  const references: Array<{ index: number; messageId: string }> = [];
  for (const [index, message] of messages.entries()) {
    const messageId = readChatHistoryReplyMessageId(message);
    if (messageId) {
      references.push({ index, messageId });
      if (!messageId.startsWith(CHAT_PENDING_INPUT_MESSAGE_PREFIX)) {
        targets.add(messageId);
      }
    }
  }
  if (!references.length) {
    return messages;
  }
  const replies = new Map<string, ChatMessageGetResult>();
  if (targets.size) {
    const messageIds = [...targets];
    const originals = await options.readers.readSessionMessagesByIdsAsync(
      {
        agentId: params.sessionAgentId,
        sessionId: params.sessionId,
        sessionKey: params.canonicalKey,
        storePath: params.storePath,
        sessionEntry: params.entry,
      },
      {
        messageIds,
        replyPreview: { includePluginSteering: params.includePluginSteering },
        options: {
          allowResetArchiveFallback: true,
          historyVisibility: { sessionStartedAt: params.entry?.sessionStartedAt },
        },
      },
    );
    const profile =
      !options.deferProfileDisplay && options.resolveCurrentUserProfileDisplay
        ? createCurrentUserProfileMessageProjector(options.resolveCurrentUserProfileDisplay)
        : undefined;
    for (const [index, original] of originals.entries()) {
      const message = asOptionalRecord(original.message);
      let preview = message;
      if (preview && options.resolveCronJobName) {
        preview = projectForwardedMessages([preview], options.resolveCronJobName)[0];
      }
      if (preview && profile) {
        preview = profile(preview);
      }
      const reply: ChatMessageGetResult =
        original.oversized || (preview && preview !== message && jsonUtf8Bytes(preview) > 8 * 1024)
          ? { ok: false, unavailableReason: "oversized" }
          : preview
            ? { ok: true, message: preview }
            : { ok: false, unavailableReason: original.found ? "not_visible" : "not_found" };
      replies.set(messageIds[index]!, reply);
    }
  }
  const result = messages.slice();
  for (const { index, messageId } of references) {
    const record = asOptionalRecord(messages[index])!;
    const metadata = asOptionalRecord(record["__openclaw"]);
    const reply = replies.get(messageId) ?? { ok: false, unavailableReason: "not_found" };
    result[index] = { ...record, __openclaw: { ...metadata, replyToMessage: reply } };
  }
  return result;
}
