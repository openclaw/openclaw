import type { Message } from "grammy/types";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { resolveTelegramAccountOwnerAgentId } from "./account-owner.js";
import type { TelegramThreadSpec } from "./bot/helpers.js";
import { buildTelegramSelfSenderName } from "./group-history-window.js";
import { resolveTelegramMessageCacheScope } from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";
import type { TelegramPromptContextProjection } from "./prompt-context-projection.js";
import { resolveTelegramProviderObservedThreadSpec } from "./provider-thread-proof.js";
import { observeTelegramTopic } from "./topic-name-cache.js";

type TelegramOutboundPromptContextUser = {
  id?: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
};

export type TelegramOutboundPromptContextMessage = {
  message_id?: number;
  chat?: { id?: string | number; type?: string; title?: string; username?: string };
  date?: number;
  from?: TelegramOutboundPromptContextUser;
  sender_chat?: { id?: number; title?: string; username?: string };
  sender_business_bot?: TelegramOutboundPromptContextUser;
  openclaw_prompt_context_timestamp_ms?: number;
  text?: string;
  caption?: string;
  message_thread_id?: number;
  is_topic_message?: boolean;
  direct_messages_topic?: { topic_id?: number };
};

type TelegramOutboundPromptContextAccount = {
  accountId: string;
  name?: string;
  bot?: { first_name?: string; username?: string };
};

function inferTelegramChatType(chatId: string | number): "private" | "supergroup" {
  return String(chatId).startsWith("-") ? "supergroup" : "private";
}

export async function recordOutboundMessageForPromptContext(params: {
  cfg: OpenClawConfig;
  account: TelegramOutboundPromptContextAccount;
  chatId: string | number;
  message: TelegramOutboundPromptContextMessage;
  messageId: number;
  botUserId?: number;
  text?: string;
  messageThreadId?: number;
  successfulSendThread?: TelegramThreadSpec;
  contextThread?: TelegramThreadSpec;
  inboundDmTopicId?: number;
  historyEligible?: false;
  promptContextProjection?: TelegramPromptContextProjection;
  ownerAgentId?: string;
}): Promise<boolean> {
  try {
    const providerObservedThread = resolveTelegramProviderObservedThreadSpec({
      message: params.message,
      successfulSendThread: params.successfulSendThread ?? params.contextThread,
    });
    const messageThreadId = providerObservedThread?.id ?? params.messageThreadId;
    const chat = params.message.chat ?? {};
    // Telegram may omit the topic flag on a bot reply. Only inherit the inbound
    // topic when the receipt confirms its chat and thread. A reply ID alone is ambiguous.
    const sameChat = String(chat.id) === String(params.chatId);
    const confirmedDmTopic =
      sameChat &&
      providerObservedThread?.scope === "dm" &&
      (params.message.is_topic_message === true ||
        params.successfulSendThread?.scope === "dm" ||
        (params.inboundDmTopicId !== undefined &&
          params.inboundDmTopicId === providerObservedThread.id));
    if (sameChat && providerObservedThread) {
      await observeTelegramTopic({
        cfg: params.cfg,
        accountId: params.account.accountId,
        chatId: params.chatId,
        thread: providerObservedThread,
        isDmTopic: confirmedDmTopic,
        botUserId: params.botUserId,
        defaultAgentId: params.ownerAgentId,
      });
    }
    const text = params.message.text ?? params.message.caption ?? params.text;
    const rawSender = params.message.from;
    const stableSender = params.message.sender_chat ? undefined : rawSender;
    const selfSenderName = buildTelegramSelfSenderName(
      params.account.name,
      params.account.bot ?? stableSender,
    );
    const cacheMessage: TelegramOutboundPromptContextMessage = {
      ...params.message,
      message_id: params.messageId,
      date:
        typeof params.message.date === "number" && Number.isFinite(params.message.date)
          ? params.message.date
          : Math.floor(Date.now() / 1000),
      chat: {
        id: chat.id ?? params.chatId,
        type: chat.type ?? inferTelegramChatType(params.chatId),
        ...(chat.title ? { title: chat.title } : {}),
        ...(chat.username ? { username: chat.username } : {}),
      },
      from: {
        id: params.message.sender_chat ? 0 : (stableSender?.id ?? params.botUserId ?? 0),
        is_bot: true,
        first_name: selfSenderName,
        ...(stableSender?.username ? { username: stableSender.username } : {}),
      },
      ...(text ? { text } : {}),
      ...(messageThreadId !== undefined ? { message_thread_id: messageThreadId } : {}),
    };
    const cache = createTelegramMessageCache({
      scope: resolveTelegramMessageCacheScope(
        resolveStorePath(params.cfg.session?.store, {
          agentId:
            params.ownerAgentId?.trim() ||
            resolveTelegramAccountOwnerAgentId({
              cfg: params.cfg,
              accountId: params.account.accountId,
            }),
        }),
      ),
    });
    await cache.record({
      accountId: params.account.accountId,
      chatId: params.chatId,
      msg: cacheMessage as Message,
      historyEligible: params.historyEligible ?? true,
      ...(params.botUserId !== undefined ? { botUserId: params.botUserId } : {}),
      ...(params.promptContextProjection
        ? { promptContextProjection: params.promptContextProjection }
        : {}),
      ...(providerObservedThread ? { providerObservedThread } : {}),
      confirmedDmTopic,
      ...(messageThreadId !== undefined ? { threadId: messageThreadId } : {}),
    });
    return true;
  } catch (error) {
    const chatType = params.message.chat?.type ?? inferTelegramChatType(params.chatId);
    if (chatType === "group" || chatType === "supergroup") {
      throw error;
    }
    logVerbose(`telegram: failed to record outbound message context: ${String(error)}`);
    return false;
  }
}
