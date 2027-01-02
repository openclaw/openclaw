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
  isTelegramMessageFromCurrentBot,
} from "./message-cache-codec.js";
import { resolveTelegramMessageCacheScope } from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";
import { parseTelegramTarget } from "./targets.js";
import { resolveTelegramSendThreadSpec } from "./thread-spec.js";
import { resolveTelegramBotUserIdFromToken } from "./token-fingerprint.js";
import { resolveTelegramToken } from "./token.js";
import { buildTelegramConversationId, resolveTelegramTargetThread } from "./topic-conversation.js";

type ConversationReadInvocationOrigin = NonNullable<
  ChannelMessageActionContext["conversationReadOrigin"]
>;

export type TelegramMessageMutationContext = {
  conversationReadOrigin?: ConversationReadInvocationOrigin;
  requesterAccountId?: string | null;
  toolContext?: ChannelThreadingToolContext;
  assertScheduledMessageEdit?: ChannelMessageActionContext["assertScheduledMessageEdit"];
};

const TOPIC_BINDING_ERROR =
  "Delegated Telegram message mutation requires a provider-observed binding to the exact current topic and account.";
const CONVERSATION_BINDING_ERROR =
  "Delegated Telegram conversation read requires the exact current chat and account.";

type CurrentTelegramConversation = {
  matchesChat: boolean;
  threadId?: number;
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
  const threadIds = [
    ...parsedTargets.map((target) => target.messageThreadId),
    parseStrictPositiveInteger(toolContext.currentThreadTs),
  ].filter((value): value is number => value !== undefined);
  const threadId = threadIds[0];
  const matchesChat =
    targets.length > 0 &&
    parsedTargets.every((target) => target.chatId === chatId) &&
    (threadId === undefined || threadIds.every((value) => value === threadId));
  return { matchesChat, threadId };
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
      target.messageThreadId !== currentConversation.threadId)
  ) {
    throw new Error(CONVERSATION_BINDING_ERROR);
  }
  return target.chatId;
}

export async function resolveTelegramMessageMutationChatId(params: {
  chatId: string | number;
  messageId: number;
  action?: "edit";
  cfg: OpenClawConfig;
  accountId?: string | null;
  context?: TelegramMessageMutationContext;
}): Promise<string | number> {
  const target = parseTelegramTarget(String(params.chatId));
  const assertScheduledEdit =
    params.action === "edit" ? params.context?.assertScheduledMessageEdit : undefined;
  const editTarget = {
    target: buildTelegramConversationId({
      chatId: target.chatId,
      thread: resolveTelegramTargetThread(target),
    }),
    messageId: String(params.messageId),
  };
  assertScheduledEdit?.(editTarget);
  if (!assertScheduledEdit && params.context?.conversationReadOrigin === "direct-operator") {
    return target.messageThreadId === undefined ? params.chatId : target.chatId;
  }

  const currentConversation = resolveCurrentTelegramConversation(
    params.context?.toolContext,
    target.chatId,
  );
  const selectedAccountId = assertScheduledEdit
    ? normalizeOptionalAccountId(params.accountId ?? resolveDefaultTelegramAccountId(params.cfg))
    : resolveMatchingTelegramRequesterAccount(params);
  if (!selectedAccountId || (!assertScheduledEdit && !currentConversation.matchesChat)) {
    throw new Error(TOPIC_BINDING_ERROR);
  }

  const threadId =
    target.messageThreadId ?? (assertScheduledEdit ? undefined : currentConversation.threadId);
  if (threadId === undefined && !assertScheduledEdit) {
    return target.chatId;
  }
  if (!assertScheduledEdit && currentConversation.threadId !== threadId) {
    throw new Error(TOPIC_BINDING_ERROR);
  }

  const currentMessageId = parseStrictPositiveInteger(
    params.context?.toolContext?.currentMessageId,
  );
  if (!assertScheduledEdit && currentMessageId === params.messageId) {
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
  assertScheduledEdit?.(editTarget);
  const threadSpec =
    resolveTelegramSendThreadSpec({
      targetMessageThreadId: target.messageThreadId,
      targetDirectMessagesTopicId: target.directMessagesTopicId,
      chatType: target.chatType,
    }) ?? { scope: "none" };
  const hasBinding = assertScheduledEdit
    ? cached?.threadBinding?.kind === "provider-observed-v1" &&
      cached.threadBinding.threadSpec.scope === threadSpec.scope &&
      cached.threadBinding.threadSpec.id === threadSpec.id
    : hasProviderObservedTelegramThreadBinding(cached, threadId);
  if (!hasBinding) {
    throw new Error(
      assertScheduledEdit
        ? "Scheduled Telegram edits require a provider-observed binding to this exact account, topic and message. Reply to the original bot message in that Telegram topic using this account, then retry the automation."
        : TOPIC_BINDING_ERROR,
    );
  }
  if (assertScheduledEdit) {
    const botUserId = resolveTelegramBotUserIdFromToken(
      resolveTelegramToken(params.cfg, { accountId: selectedAccountId }).token,
    );
    if (
      botUserId === undefined ||
      !cached ||
      !isTelegramMessageFromCurrentBot(cached.sourceMessage, botUserId)
    ) {
      throw new Error(
        "Scheduled Telegram edits require a provider-observed message authored by the current bot.",
      );
    }
  }
  return target.chatId;
}
