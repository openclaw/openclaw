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
import { hasProviderObservedTelegramThreadBinding } from "./message-cache-codec.js";
import { resolveTelegramMessageCacheScope } from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";
import { parseTelegramTarget } from "./targets.js";
import { resolveTelegramSendThreadSpec, type TelegramThreadSpec } from "./thread-spec.js";

type ConversationReadInvocationOrigin = NonNullable<
  ChannelMessageActionContext["conversationReadOrigin"]
>;

export type TelegramMessageMutationContext = {
  conversationReadOrigin?: ConversationReadInvocationOrigin;
  requesterAccountId?: string | null;
  toolContext?: ChannelThreadingToolContext;
};

export const TOPIC_BINDING_ERROR =
  "Delegated Telegram message mutation requires a provider-observed binding to the exact current topic and account.";
const CONVERSATION_BINDING_ERROR =
  "Delegated Telegram conversation read requires the exact current chat and account.";

type CurrentTelegramConversation = {
  matchesChat: boolean;
  thread?: TelegramThreadSpec;
};

function resolveCurrentTelegramConversation(
  toolContext: ChannelThreadingToolContext | undefined,
  chatId: string,
): CurrentTelegramConversation {
  if (toolContext?.currentChannelProvider?.trim().toLowerCase() !== "telegram") {
    return { matchesChat: false };
  }
  const targets = [toolContext.currentChannelId, toolContext.currentMessagingTarget].filter(
    (value): value is string => typeof value === "string" && Boolean(value.trim()),
  );
  const parsedTargets = targets.map((value) => parseTelegramTarget(value));
  const currentThreadId = parseStrictPositiveInteger(toolContext.currentThreadTs);
  const threads = parsedTargets
    .map((target) =>
      resolveTelegramSendThreadSpec({
        targetMessageThreadId: target.messageThreadId,
        targetDirectMessagesTopicId: target.directMessagesTopicId,
        chatType: target.chatType,
      }),
    )
    .filter((thread) => thread !== undefined);
  const thread =
    threads[0] ??
    resolveTelegramSendThreadSpec({
      messageThreadId: currentThreadId,
      chatType: parsedTargets[0]?.chatType,
    });
  const matchesChat =
    targets.length > 0 &&
    parsedTargets.every((target) => target.chatId === chatId) &&
    (currentThreadId === undefined || thread?.id === currentThreadId) &&
    threads.every((candidate) => candidate.scope === thread?.scope && candidate.id === thread.id);
  return { matchesChat, thread };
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
  const currentConversation = resolveCurrentTelegramConversation(
    params.context?.toolContext,
    target.chatId,
  );
  if (
    !resolveMatchingTelegramRequesterAccount(params) ||
    !currentConversation.matchesChat ||
    (target.messageThreadId !== undefined &&
      target.messageThreadId !== currentConversation.thread?.id)
  ) {
    throw new Error(CONVERSATION_BINDING_ERROR);
  }
  return target.chatId;
}

export async function resolveTelegramMessageMutationChatId(params: {
  chatId: string | number;
  messageId: number;
  threadId?: number;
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
    target.chatId,
  );
  const selectedAccountId = resolveMatchingTelegramRequesterAccount(params);
  if (!selectedAccountId || !currentConversation.matchesChat) {
    throw new Error(TOPIC_BINDING_ERROR);
  }

  const { thread } = currentConversation;
  const requestedThread = resolveTelegramSendThreadSpec({
    targetMessageThreadId: target.messageThreadId,
    targetDirectMessagesTopicId: target.directMessagesTopicId,
    chatType: target.chatType,
  });
  if (
    (requestedThread &&
      (requestedThread.scope !== thread?.scope || requestedThread.id !== thread.id)) ||
    (params.threadId !== undefined && params.threadId !== thread?.id)
  ) {
    throw new Error(TOPIC_BINDING_ERROR);
  }
  if (!thread) {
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
  if (!hasProviderObservedTelegramThreadBinding(cached, thread)) {
    throw new Error(TOPIC_BINDING_ERROR);
  }
  return target.chatId;
}
