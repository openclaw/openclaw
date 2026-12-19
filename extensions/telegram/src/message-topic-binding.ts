import { normalizeOptionalAccountId } from "openclaw/plugin-sdk/account-core";
import {
  readPositiveIntegerParam,
  readStringOrNumberParam,
} from "openclaw/plugin-sdk/channel-actions";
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
import { parseTelegramTarget } from "./targets.js";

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

export function resolveCurrentTelegramConversation(
  toolContext: ChannelThreadingToolContext | undefined,
  args: Record<string, unknown> | undefined,
  error: string,
) {
  if (toolContext?.currentChannelProvider?.trim().toLowerCase() !== "telegram") {
    throw new Error(error);
  }
  const currentTargets = [toolContext.currentChannelId, toolContext.currentMessagingTarget]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map(parseTelegramTarget);
  const chatId = currentTargets[0]?.chatId;
  const contextThread = parseStrictPositiveInteger(toolContext.currentThreadTs);
  if (args && toolContext.currentThreadTs != null && contextThread === undefined) {
    throw new Error(error);
  }
  const threaded = currentTargets.find(
    (target) =>
      target.messageThreadId !== undefined || (args && target.directMessagesTopicId !== undefined),
  );
  const directTopic = threaded?.directMessagesTopicId !== undefined;
  const threadId = contextThread ?? threaded?.directMessagesTopicId ?? threaded?.messageThreadId;
  const matches = (target: ReturnType<typeof parseTelegramTarget>) =>
    target.chatId === chatId &&
    (!args ||
      target.directMessagesTopicId === undefined ||
      (directTopic && target.directMessagesTopicId === threadId)) &&
    (target.messageThreadId === undefined || (!directTopic && target.messageThreadId === threadId));
  if (!chatId || !currentTargets.every(matches)) {
    throw new Error(error);
  }
  if (args) {
    for (const key of ["target", "to", "chatId", "channelId"]) {
      const requested = readStringOrNumberParam(args, key);
      if (requested !== undefined && !matches(parseTelegramTarget(requested))) {
        throw new Error(error);
      }
    }
    for (const key of ["threadId", "messageThreadId"]) {
      const requested = readPositiveIntegerParam(args, key);
      if (requested !== undefined && requested !== threadId) {
        throw new Error(error);
      }
    }
  }
  return { chatId, threadId, directTopic };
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
  args: Record<string, unknown>;
  cfg: OpenClawConfig;
  accountId?: string | null;
  context?: TelegramMessageMutationContext;
}): string {
  const requestedTarget =
    readStringOrNumberParam(params.args, "chatId") ??
    readStringOrNumberParam(params.args, "channelId") ??
    readStringOrNumberParam(params.args, "to") ??
    params.context?.toolContext?.currentChannelId ??
    params.context?.toolContext?.currentMessagingTarget;
  if (requestedTarget == null || !String(requestedTarget).trim()) {
    throw new Error("Telegram emoji-list requires a chatId or current Telegram conversation.");
  }
  if (params.context?.conversationReadOrigin === "direct-operator") {
    return parseTelegramTarget(String(requestedTarget)).chatId;
  }
  if (!resolveMatchingTelegramRequesterAccount(params)) {
    throw new Error(CONVERSATION_BINDING_ERROR);
  }
  return resolveCurrentTelegramConversation(
    params.context?.toolContext,
    params.args,
    CONVERSATION_BINDING_ERROR,
  ).chatId;
}

export async function resolveTelegramMessageMutationChatId(params: {
  reaction?: Record<string, unknown>;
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

  const { chatId, threadId, directTopic } = resolveCurrentTelegramConversation(
    params.context?.toolContext,
    params.reaction,
    TOPIC_BINDING_ERROR,
  );
  const selectedAccountId = resolveMatchingTelegramRequesterAccount(params);
  if (
    !selectedAccountId ||
    target.chatId !== chatId ||
    (target.messageThreadId !== undefined && target.messageThreadId !== threadId)
  ) {
    throw new Error(TOPIC_BINDING_ERROR);
  }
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
