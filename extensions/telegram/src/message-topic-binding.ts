import { normalizeOptionalAccountId } from "openclaw/plugin-sdk/account-core";
import type {
  ChannelMessageActionContext,
  ChannelThreadingToolContext,
} from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { resolveTelegramAccountOwnerAgentId } from "./account-owner.js";
import { resolveDefaultTelegramAccountId } from "./accounts.js";
import {
  hasProviderObservedTelegramThreadBinding,
  resolveProviderObservedTelegramThreadSpec,
} from "./message-cache-codec.js";
import { resolveTelegramMessageCacheScope } from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";
import { parseTelegramTarget, type TelegramTarget } from "./targets.js";

type ConversationReadInvocationOrigin = NonNullable<
  ChannelMessageActionContext["conversationReadOrigin"]
>;

export type TelegramMessageMutationContext = {
  conversationReadOrigin?: ConversationReadInvocationOrigin;
  requesterAccountId?: string | null;
  toolContext?: ChannelThreadingToolContext;
};

const TOPIC_BINDING_ERROR =
  "Delegated Telegram message mutation requires a provider-observed binding to the exact current topic and account.";
const CONVERSATION_BINDING_ERROR =
  "Delegated Telegram conversation read requires the exact current chat and account.";

function resolveCurrentTelegramConversation(
  toolContext: ChannelThreadingToolContext | undefined,
  requested: TelegramTarget,
  reaction = false,
) {
  if (toolContext?.currentChannelProvider?.trim().toLowerCase() !== "telegram") {
    return undefined;
  }
  const targets = [toolContext.currentChannelId, toolContext.currentMessagingTarget]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map(parseTelegramTarget);
  const contextThread = parseStrictPositiveInteger(toolContext.currentThreadTs);
  const threaded = targets.find(
    (t) => t.messageThreadId !== undefined || (reaction && t.directMessagesTopicId !== undefined),
  );
  const directTopic = threaded?.directMessagesTopicId !== undefined;
  const threadId = contextThread ?? threaded?.directMessagesTopicId ?? threaded?.messageThreadId;
  const matchesChat =
    targets.length > 0 &&
    (!reaction || toolContext.currentThreadTs == null || contextThread !== undefined) &&
    [...targets, requested].every(
      (target) =>
        target.chatId === requested.chatId &&
        (!reaction ||
          target.directMessagesTopicId === undefined ||
          (directTopic && target.directMessagesTopicId === threadId)) &&
        (target.messageThreadId === undefined ||
          (!directTopic && target.messageThreadId === threadId)),
    );
  return matchesChat ? { threadId, directTopic } : undefined;
}

function resolveMatchingTelegramRequesterAccount(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  context?: TelegramMessageMutationContext;
}): string | undefined {
  const accountId = normalizeOptionalAccountId(
    params.accountId ?? resolveDefaultTelegramAccountId(params.cfg),
  );
  const requesterAccountId = normalizeOptionalAccountId(params.context?.requesterAccountId);
  return accountId && accountId === requesterAccountId ? accountId : undefined;
}

export function resolveTelegramConversationReadChatId(params: {
  chatId?: string | number;
  cfg: OpenClawConfig;
  accountId?: string | null;
  context?: TelegramMessageMutationContext;
}): string {
  const currentTarget =
    params.context?.toolContext?.currentChannelId ??
    params.context?.toolContext?.currentMessagingTarget;
  const requestedTarget = params.chatId ?? currentTarget;
  if (requestedTarget == null || !String(requestedTarget).trim()) {
    throw new Error("Telegram emoji-list requires a chatId or current Telegram conversation.");
  }
  const target = parseTelegramTarget(String(requestedTarget));
  if (params.context?.conversationReadOrigin === "direct-operator") {
    return target.chatId;
  }
  if (
    !resolveMatchingTelegramRequesterAccount(params) ||
    !resolveCurrentTelegramConversation(params.context?.toolContext, target, true)
  ) {
    throw new Error(CONVERSATION_BINDING_ERROR);
  }
  return target.chatId;
}

export async function resolveTelegramMessageMutationChatId(params: {
  reaction?: boolean;
  chatId: string | number;
  messageId: number;
  cfg: OpenClawConfig;
  accountId?: string | null;
  context?: TelegramMessageMutationContext;
}): Promise<string | number> {
  const target = parseTelegramTarget(String(params.chatId));
  if (params.context?.conversationReadOrigin === "direct-operator") {
    return target.messageThreadId === undefined ? params.chatId : target.chatId;
  }

  const currentConversation = resolveCurrentTelegramConversation(
    params.context?.toolContext,
    target,
    params.reaction,
  );
  const selectedAccountId = resolveMatchingTelegramRequesterAccount(params);
  if (!selectedAccountId || !currentConversation) {
    throw new Error(TOPIC_BINDING_ERROR);
  }

  const { threadId, directTopic } = currentConversation;
  if (
    threadId === undefined &&
    !(params.reaction && params.context?.toolContext?.sameChannelThreadRequired)
  ) {
    return target.chatId;
  }

  const currentMessageId = parseStrictPositiveInteger(
    params.context?.toolContext?.currentMessageId,
  );
  if (currentMessageId === params.messageId) {
    return target.chatId;
  }

  const cache = createTelegramMessageCache({
    scope: resolveTelegramMessageCacheScope(
      resolveStorePath(params.cfg.session?.store, {
        agentId: resolveTelegramAccountOwnerAgentId({
          cfg: params.cfg,
          accountId: selectedAccountId,
        }),
      }),
    ),
  });
  const cached = await cache.get({
    accountId: selectedAccountId,
    chatId: target.chatId,
    messageId: String(params.messageId),
  });
  if (params.reaction) {
    const observed = resolveProviderObservedTelegramThreadSpec(cached);
    if (
      !cached?.threadBinding ||
      cached.threadId !== threadId?.toString() ||
      observed?.id !== threadId ||
      (observed?.scope === "direct-messages") !== directTopic
    ) {
      throw new Error(TOPIC_BINDING_ERROR);
    }
  } else if (!hasProviderObservedTelegramThreadBinding(cached, threadId)) {
    throw new Error(TOPIC_BINDING_ERROR);
  }
  return target.chatId;
}
