import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import type { ChatMessageGetResult } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ChatHistoryPageParams } from "../config/sessions/session-history-types.js";
import { jsonUtf8Bytes } from "../infra/json-utf8-bytes.js";
import {
  projectChatDisplayMessage,
  type ChatDisplayProjectionOptions,
} from "./chat-display-projection.core.js";
import type { LinkedChannelSenderDisplayPreparation } from "./chat-display-projection.linked-sender-preparation.js";
import {
  projectLinkedChannelSenderDisplay,
  requiresLinkedChannelSenderDisplayRead,
} from "./chat-display-projection.linked-senders.js";
import type { SessionTranscriptPageReader } from "./session-transcript-read.types.js";

/** Batch label projection includes quoted originals without recursively following their replies. */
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

/** Only visible rows select originals. Pending inputs are joined separately, never via transcript IDs. */
export async function prepareChatHistoryReplyMessages(
  messages: readonly unknown[],
  pageSenders: readonly unknown[],
  params: ChatHistoryPageParams,
  options: Pick<
    ChatDisplayProjectionOptions,
    "resolveCronJobName" | "resolveCurrentUserProfileDisplay"
  > & {
    readers: Pick<
      SessionTranscriptPageReader,
      "readSessionMessageByIdAsync" | "subagentCoordination"
    >;
    deferProfileDisplay?: boolean;
    prepareLinkedChannelDisplay?: LinkedChannelSenderDisplayPreparation;
  },
) {
  const replies = new Map<string, ChatMessageGetResult>();
  const quoteSenders = new Map<string, unknown>();
  for (const message of messages) {
    const messageId = readChatHistoryReplyMessageId(message);
    if (
      !messageId ||
      !params.sessionId ||
      replies.has(messageId) ||
      messageId.startsWith(CHAT_PENDING_INPUT_MESSAGE_PREFIX)
    ) {
      continue;
    }
    const original = await options.readers.readSessionMessageByIdAsync(
      {
        agentId: params.sessionAgentId,
        sessionId: params.sessionId,
        sessionKey: params.canonicalKey,
        storePath: params.storePath,
        sessionEntry: params.entry,
      },
      messageId,
      {
        allowResetArchiveFallback: true,
        historyVisibility: { sessionStartedAt: params.entry?.sessionStartedAt },
      },
    );
    const projected =
      original.message && !original.oversized && !original.historyHidden
        ? projectChatDisplayMessage(original.message, {
            maxChars: 500,
            includePluginSteering: params.includePluginSteering,
            subagentCoordination: options.readers.subagentCoordination,
            resolveCronJobName: options.resolveCronJobName,
            ...(options.deferProfileDisplay
              ? {}
              : { resolveCurrentUserProfileDisplay: options.resolveCurrentUserProfileDisplay }),
          })
        : undefined;
    // Quoted previews never disclose model identity.
    const preview = projected ? { ...projected } : undefined;
    if (preview) {
      delete preview.provider;
      delete preview.model;
    }
    const reply: ChatMessageGetResult =
      original.oversized || (preview && jsonUtf8Bytes(preview) > 8 * 1024)
        ? { ok: false, unavailableReason: "oversized" }
        : preview
          ? { ok: true, message: preview }
          : { ok: false, unavailableReason: original.found ? "not_visible" : "not_found" };
    replies.set(messageId, reply);
    if (
      reply.ok &&
      options.prepareLinkedChannelDisplay &&
      requiresLinkedChannelSenderDisplayRead(original.message)
    ) {
      // Keep only the validated sender facts beside the bounded preview, not the raw body or attachments.
      const metadata = asOptionalRecord(asOptionalRecord(original.message)?.["__openclaw"]);
      const origin = asOptionalRecord(metadata?.requesterOrigin);
      quoteSenders.set(messageId, {
        role: "user",
        __openclaw: {
          senderIdentity: metadata?.senderIdentity,
          requesterOrigin: {
            sessionKey: origin?.sessionKey,
            operatorProfileId: origin?.operatorProfileId,
            delegatedCreatorProfileId: origin?.delegatedCreatorProfileId,
          },
        },
      });
    }
  }
  const resolveLinkedChannelSenderDisplay = await options.prepareLinkedChannelDisplay?.(
    quoteSenders.size ? [...pageSenders, ...quoteSenders.values()] : pageSenders,
  );
  for (const [messageId, sender] of quoteSenders) {
    const display = resolveLinkedChannelSenderDisplay?.(sender);
    if (!display) {
      continue;
    }
    const message = projectLinkedChannelSenderDisplay(
      replies.get(messageId)?.message,
      () => display,
    );
    // Optional author details must not displace an already bounded, sanitized preview.
    if (jsonUtf8Bytes(message) <= 8 * 1024) {
      replies.set(messageId, { ok: true, message });
    }
  }
  return {
    resolveLinkedChannelSenderDisplay,
    attach: (message: unknown) => {
      const record = asOptionalRecord(message);
      const messageId = readChatHistoryReplyMessageId(message);
      if (!record || !messageId) {
        return message;
      }
      const replyToMessage = replies.get(messageId) ?? {
        ok: false,
        unavailableReason: "not_found",
      };
      return {
        ...record,
        __openclaw: { ...asOptionalRecord(record["__openclaw"]), replyToMessage },
      };
    },
  };
}
