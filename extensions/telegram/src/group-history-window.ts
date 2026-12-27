import type { Message } from "grammy/types";
import type { HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import {
  readAmbientTranscriptWatermarkAsync,
  resolveAmbientTranscriptWatermarkKey,
} from "openclaw/plugin-sdk/session-store-runtime";
import { asOptionalRecord, isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type {
  TelegramAmbientTranscriptWatermark,
  TelegramMessageContextSessionRuntime,
  TelegramPromptContextEntry,
} from "./bot-message-context.types.js";

const TELEGRAM_SELF_SENDER_SUFFIX = " (you)";

export function buildTelegramSelfSenderName(
  configuredName?: string,
  telegramIdentity?: { first_name?: string; username?: string },
): string {
  const name =
    configuredName?.trim() ||
    telegramIdentity?.first_name?.trim() ||
    telegramIdentity?.username?.trim() ||
    "OpenClaw";
  return `${name}${TELEGRAM_SELF_SENDER_SUFFIX}`;
}

export function isTelegramSelfSenderName(name: string | undefined): name is string {
  return name?.endsWith(TELEGRAM_SELF_SENDER_SUFFIX) === true;
}

function numericMessageId(value: string | undefined): number | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function isTelegramHistoryEntryAfterAmbientWatermark(
  entry: Pick<HistoryEntry, "messageId" | "timestamp">,
  watermark: TelegramAmbientTranscriptWatermark | undefined,
): boolean {
  if (!watermark) {
    return true;
  }
  const { timestamp } = entry;
  const { timestampMs } = watermark;
  const hasTimestamps = timestamp !== undefined && timestampMs !== undefined;
  if (hasTimestamps && timestamp !== timestampMs) {
    return timestamp > timestampMs;
  }
  const entryMessageId = numericMessageId(entry.messageId);
  const watermarkMessageId = numericMessageId(watermark.messageId);
  if (entryMessageId !== undefined && watermarkMessageId !== undefined) {
    return entryMessageId > watermarkMessageId;
  }
  return !hasTimestamps && entry.messageId !== watermark.messageId;
}

function telegramPromptMessages(payload: Record<string, unknown> | undefined) {
  return Array.isArray(payload?.["messages"]) ? payload["messages"].filter(isRecord) : [];
}

function promptMessagePosition(
  message: Record<string, unknown>,
): Pick<HistoryEntry, "messageId" | "timestamp"> {
  const { message_id: messageId, timestamp_ms: timestamp } = message;
  return {
    messageId: typeof messageId === "string" ? messageId : undefined,
    timestamp: typeof timestamp === "number" ? timestamp : undefined,
  };
}

export function isTelegramChatWindowPromptContext(entry: TelegramPromptContextEntry): boolean {
  return entry.source === "telegram" && entry.type === "chat_window";
}

export function selectTelegramSenderMediaMessageIds(params: {
  promptContext: readonly TelegramPromptContextEntry[];
  senderId: string;
  sinceMs: number;
}): string[] {
  return params.promptContext.flatMap((entry) =>
    isTelegramChatWindowPromptContext(entry)
      ? telegramPromptMessages(asOptionalRecord(entry.payload)).flatMap((message) => {
          const messageId = message["message_id"];
          const timestamp = message["timestamp_ms"];
          return typeof messageId === "string" &&
            message["sender_id"] === params.senderId &&
            typeof message["media_ref"] === "string" &&
            typeof timestamp === "number" &&
            timestamp >= params.sinceMs
            ? [messageId]
            : [];
        })
      : [],
  );
}

export function telegramPromptContextHistory(
  promptContext: readonly TelegramPromptContextEntry[],
): HistoryEntry[] {
  return promptContext.flatMap((entry) =>
    isTelegramChatWindowPromptContext(entry)
      ? telegramPromptMessages(asOptionalRecord(entry.payload)).flatMap((message) =>
          typeof message["body"] === "string" && typeof message["sender"] === "string"
            ? [
                {
                  sender: message["sender"],
                  body: message["body"],
                  ...(typeof message["message_id"] === "string"
                    ? { messageId: message["message_id"] }
                    : {}),
                  ...(typeof message["timestamp_ms"] === "number"
                    ? { timestamp: message["timestamp_ms"] }
                    : {}),
                },
              ]
            : [],
        )
      : [],
  );
}

function resolveNextTelegramAmbientWatermark(
  promptContext: readonly TelegramPromptContextEntry[],
  receivedMessages: readonly Pick<Message, "message_id" | "date">[],
): TelegramAmbientTranscriptWatermark | undefined {
  const given = [
    ...promptContext
      .filter(isTelegramChatWindowPromptContext)
      .flatMap((entry) => telegramPromptMessages(asOptionalRecord(entry.payload)))
      .map(promptMessagePosition),
    ...receivedMessages.map((message) => ({
      messageId: String(message.message_id),
      timestamp: message.date ? message.date * 1000 : undefined,
    })),
  ];
  let newest: TelegramAmbientTranscriptWatermark | undefined;
  for (const { messageId, timestamp } of given) {
    if (
      messageId &&
      isTelegramHistoryEntryAfterAmbientWatermark({ messageId, timestamp }, newest)
    ) {
      newest = { messageId, timestampMs: timestamp };
    }
  }
  return newest;
}

function selectTelegramGroupPromptContext(params: {
  promptContext: readonly TelegramPromptContextEntry[];
  historyLimit: number;
  ambientWatermark?: TelegramAmbientTranscriptWatermark;
  includeBeforeSelf: boolean;
}): TelegramPromptContextEntry[] {
  return params.promptContext.flatMap((entry) => {
    if (!isTelegramChatWindowPromptContext(entry)) {
      return [entry];
    }
    const payload = asOptionalRecord(entry.payload);
    const sourceMessages = telegramPromptMessages(payload);
    const recentMessages =
      params.historyLimit > 0
        ? sourceMessages
            .filter((message) =>
              isTelegramHistoryEntryAfterAmbientWatermark(
                promptMessagePosition(message),
                params.ambientWatermark,
              ),
            )
            .slice(-params.historyLimit)
        : [];
    const isSelf = (message: Record<string, unknown>) =>
      typeof message["sender"] === "string" && isTelegramSelfSenderName(message["sender"]);
    const selected = new Set(
      params.includeBeforeSelf
        ? recentMessages
        : params.ambientWatermark
          ? recentMessages.filter((message) => !isSelf(message))
          : recentMessages.slice(recentMessages.findLastIndex(isSelf) + 1),
    );
    const messages = sourceMessages.filter(
      (message) => message["is_reply_target"] === true || selected.has(message),
    );
    if (messages.length === 0) {
      return [];
    }
    if (messages.length === sourceMessages.length) {
      return [entry];
    }
    const {
      sessionTranscriptDedupeMessageIds: _projectionIds,
      sessionTranscriptAssistantTextDedupeKeys: _assistantTextKeys,
      ...selectedEntry
    } = entry;
    return [{ ...selectedEntry, payload: { ...payload, messages } }];
  });
}

export async function readTelegramAmbientWatermark(
  params: {
    accountId: string;
    chatId: number | string;
    threadId?: number;
    sessionKey: string;
    storePath: string;
  },
  runtime: Pick<
    TelegramMessageContextSessionRuntime,
    "readAmbientTranscriptWatermarkAsync" | "resolveAmbientTranscriptWatermarkKey"
  > = { readAmbientTranscriptWatermarkAsync, resolveAmbientTranscriptWatermarkKey },
): Promise<{ key: string; watermark?: TelegramAmbientTranscriptWatermark }> {
  const { accountId, chatId, threadId, sessionKey, storePath } = params;
  const key = runtime.resolveAmbientTranscriptWatermarkKey({
    channel: "telegram",
    accountId,
    conversationId: String(chatId),
    ...(threadId !== undefined ? { threadId } : {}),
  });
  return {
    key,
    watermark: await runtime.readAmbientTranscriptWatermarkAsync({ storePath, sessionKey, key }),
  };
}

export function selectTelegramGroupTurn(params: {
  promptContext: readonly TelegramPromptContextEntry[];
  historyLimit: number;
  ambient?: Awaited<ReturnType<typeof readTelegramAmbientWatermark>>;
  includeBeforeSelf: boolean;
  msg: Message;
  bufferedMessages?: readonly Message[];
  providerUpdateKind?: string;
}) {
  const { historyLimit, ambient, includeBeforeSelf, msg, bufferedMessages = [] } = params;
  const promptContext = selectTelegramGroupPromptContext({
    promptContext: params.promptContext,
    historyLimit,
    ambientWatermark: ambient?.watermark,
    includeBeforeSelf,
  });
  const receivedMessages = bufferedMessages.length > 0 ? bufferedMessages : [msg];
  const next = ambient
    ? resolveNextTelegramAmbientWatermark(
        promptContext,
        params.providerUpdateKind ? receivedMessages : [],
      )
    : undefined;
  return {
    promptContext,
    ambientTranscript: {
      AmbientTranscriptWatermarkKey: ambient?.key,
      AmbientTranscriptMessageId: next?.messageId,
      AmbientTranscriptTimestampMs: next?.timestampMs,
      AmbientTranscriptPreviousMessageId: ambient?.watermark?.messageId,
      AmbientTranscriptPreviousTimestampMs: ambient?.watermark?.timestampMs,
    },
  };
}
