import { normalizeOptionalAccountId } from "openclaw/plugin-sdk/account-core";
import {
  jsonResult,
  readPositiveIntegerParam,
  readStringOrNumberParam,
} from "openclaw/plugin-sdk/channel-actions";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { captureChannelReadAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { parseAgentSessionKey } from "openclaw/plugin-sdk/routing";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { inspectTelegramAccount } from "./account-inspect.js";
import { resolveTelegramAccountOwnerAgentId } from "./account-owner.js";
import { resolveTelegramEffectiveDmPolicy } from "./bot-access.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import {
  isTelegramHistoryNodeAllowed,
  isTelegramHistorySenderAllowed,
  readTelegramHistory,
} from "./history-policy.js";
import { resolveTelegramMessageCacheScope } from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";
import { parseTelegramTarget } from "./targets.js";
import { buildTelegramConversationId } from "./topic-conversation.js";
import { readTelegramTopicDeletions, telegramTopicDeletionKey } from "./topic-discovery-state.js";
import {
  readTelegramTopicSnapshot,
  resolveTelegramTopicNameCacheScope,
} from "./topic-name-cache.js";

type TelegramHistoryReadContext = Pick<
  ChannelMessageActionContext,
  | "sessionKey"
  | "toolContext"
  | "requesterAccountId"
  | "requesterSenderId"
  | "assertDirectAdapterHandoff"
>;

function scopeError(listing: boolean) {
  return new Error(
    listing
      ? "Telegram thread listing requires the authenticated account, chat, and exact topic. Omit the target to list the current topic."
      : "Telegram history read requires the authenticated current group session, account, chat, and exact topic.",
  );
}

function resolveReadScope(
  params: Record<string, unknown>,
  context: TelegramHistoryReadContext | undefined,
) {
  const toolContext = context?.toolContext;
  const listing = params.action === "thread-list";
  const accountId = normalizeOptionalAccountId(context?.requesterAccountId);
  const requestedAccount = normalizeOptionalAccountId(readStringOrNumberParam(params, "accountId"));
  const senderId = context?.requesterSenderId?.trim();
  if (
    !context?.sessionKey?.trim() ||
    !accountId ||
    (requestedAccount !== undefined && requestedAccount !== accountId) ||
    !senderId ||
    !/^\d+$/.test(senderId) ||
    toolContext?.currentChannelProvider?.trim().toLowerCase() !== "telegram" ||
    (toolContext.currentChatType !== undefined &&
      toolContext.currentChatType !== "group" &&
      !(listing && toolContext.currentChatType === "direct"))
  ) {
    throw scopeError(listing);
  }
  const currentTargets = [toolContext.currentChannelId, toolContext.currentMessagingTarget]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map(parseTelegramTarget);
  const chatId = currentTargets[0]?.chatId;
  const contextThread = parseStrictPositiveInteger(toolContext.currentThreadTs);
  if (toolContext.currentThreadTs != null && contextThread === undefined) {
    throw scopeError(listing);
  }
  // A channel inbox and a forum can use the same numeric topic ID. Only an
  // authenticated inbox address can select that scope, and only for listing.
  const inboxId = listing
    ? currentTargets.find((target) => target.directMessagesTopicId !== undefined)
        ?.directMessagesTopicId
    : undefined;
  const direct = listing && chatId === senderId && toolContext.currentChatType === "direct";
  // In a DM only the authenticated origin distinguishes a native topic
  // from an ordinary reply chain with the same delivery ID.
  const threadId =
    inboxId ??
    currentTargets.find((target) => target.messageThreadId !== undefined)?.messageThreadId ??
    (direct ? undefined : contextThread);
  const matches = (target: ReturnType<typeof parseTelegramTarget>) =>
    target.chatId === chatId &&
    (target.directMessagesTopicId === undefined || target.directMessagesTopicId === inboxId) &&
    (target.messageThreadId === undefined ||
      (inboxId === undefined && target.messageThreadId === threadId));
  if (
    !chatId ||
    (!direct && !/^-\d+$/.test(chatId)) ||
    (direct && inboxId !== undefined) ||
    !currentTargets.every(matches) ||
    (threadId !== undefined && threadId <= 0) ||
    (contextThread !== undefined && threadId !== undefined && contextThread !== threadId)
  ) {
    throw scopeError(listing);
  }
  for (const key of ["target", "to", "chatId", "channelId"]) {
    const requested = readStringOrNumberParam(params, key);
    if (requested === undefined) {
      continue;
    }
    if (!matches(parseTelegramTarget(requested))) {
      throw scopeError(listing);
    }
  }
  for (const [key, expected] of [
    ["threadId", threadId],
    ["messageThreadId", inboxId === undefined ? threadId : undefined],
    ["directMessagesTopicId", inboxId],
  ] as const) {
    const requested = readPositiveIntegerParam(params, key);
    if (requested !== undefined && requested !== expected) {
      throw scopeError(listing);
    }
  }
  return {
    accountId,
    chatId,
    threadId,
    senderId,
    sessionKey: context.sessionKey,
    direct,
    inbox: inboxId !== undefined,
    listing,
    currentMessageId: parseStrictPositiveInteger(toolContext.currentMessageId),
  };
}

export async function readTelegramHistoryAction(
  params: Record<string, unknown>,
  cfg: OpenClawConfig,
  context?: TelegramHistoryReadContext,
) {
  const assertReadAuthority = captureChannelReadAuthority();
  assertReadAuthority?.();
  context?.assertDirectAdapterHandoff?.();
  const scope = resolveReadScope(params, context);
  const getConfig = createRuntimeConfigReader(cfg);
  const currentConfig = getConfig();
  const currentToolContext = { ...context?.toolContext };
  const requesterAccountId = context?.requesterAccountId;
  const requesterSenderId = context?.requesterSenderId;
  const assertCurrent = () => {
    assertReadAuthority?.();
    context?.assertDirectAdapterHandoff?.();
    const current = context?.toolContext;
    if (
      getConfig() !== currentConfig ||
      context?.requesterAccountId !== requesterAccountId ||
      context?.requesterSenderId !== requesterSenderId ||
      context?.sessionKey !== scope.sessionKey ||
      current?.currentChannelProvider !== currentToolContext.currentChannelProvider ||
      current?.currentChatType !== currentToolContext.currentChatType ||
      current?.currentChannelId !== currentToolContext.currentChannelId ||
      current?.currentMessagingTarget !== currentToolContext.currentMessagingTarget ||
      current?.currentThreadTs !== currentToolContext.currentThreadTs ||
      current?.currentMessageId !== currentToolContext.currentMessageId
    ) {
      throw scopeError(scope.listing);
    }
  };
  const account = inspectTelegramAccount({ cfg: currentConfig, accountId: scope.accountId });
  if (!account.enabled || !account.configured || account.accountId !== scope.accountId) {
    throw new Error("Telegram history is unavailable for the current account.");
  }
  const policy = {
    cfg: currentConfig,
    accountId: scope.accountId,
    chatId: scope.chatId,
    threadId: scope.threadId,
    botUserId: parseStrictPositiveInteger(account.token.split(":", 1)[0]),
    assertCurrent,
  };
  if (scope.direct) {
    const { groupConfig, topicConfig } = resolveTelegramScopedGroupConfig(
      account.config,
      scope.chatId,
      scope.threadId,
    );
    if (groupConfig?.enabled === false) {
      throw new Error("This Telegram chat is disabled. Try an enabled conversation.");
    }
    if (
      resolveTelegramEffectiveDmPolicy({
        isGroup: false,
        groupConfig,
        dmPolicy: account.config.dmPolicy,
      }) === "disabled"
    ) {
      throw new Error("The Telegram DM policy blocks this chat. Try an enabled conversation.");
    }
    if (topicConfig?.enabled === false) {
      throw new Error("This private Telegram topic is disabled. Switch to an enabled topic.");
    }
  }
  const assertAllowed = async () => {
    if (
      !scope.direct &&
      !(await isTelegramHistorySenderAllowed({ ...policy, senderId: scope.senderId }))
    ) {
      throw new Error("Telegram history read is not permitted by the current group policy.");
    }
    assertCurrent();
  };
  await assertAllowed();
  if (scope.listing) {
    if (
      params.pageToken ||
      params.guildId ||
      params.includeArchived ||
      params.before ||
      params.after
    ) {
      throw new Error(
        "Telegram can only list your current topic in this session. Omit paging and guild filters.",
      );
    }
    const cacheScope = resolveTelegramTopicNameCacheScope({
      cfg: currentConfig,
      accountId: scope.accountId,
      defaultAgentId: parseAgentSessionKey(scope.sessionKey)?.agentId,
      botUserId: policy.botUserId,
    });
    const topic =
      scope.threadId === undefined || scope.inbox
        ? undefined
        : (
            await readTelegramTopicSnapshot(scope.chatId, cacheScope, scope.direct ? "dm" : "forum")
          ).get(scope.threadId);
    assertCurrent();
    // A retained session still has its delivery ID after deletion. Check the
    // current bot's record last, including while local cleanup is pending.
    const deletionKey =
      scope.threadId !== undefined && !scope.inbox && (!scope.direct || cacheScope.botUserId)
        ? telegramTopicDeletionKey(
            scope.accountId,
            scope.chatId,
            scope.threadId,
            cacheScope.botUserId,
          )
        : undefined;
    const deleted =
      deletionKey !== undefined &&
      (await readTelegramTopicDeletions([deletionKey], assertCurrent)).has(deletionKey);
    assertCurrent();
    return jsonResult({
      ok: true,
      parent: scope.chatId,
      partial: true,
      hasMore: false,
      scope: "current",
      threads:
        scope.threadId === undefined || deleted
          ? []
          : [
              {
                threadId: String(scope.threadId),
                target: buildTelegramConversationId({
                  chatId: scope.chatId,
                  thread: {
                    id: scope.threadId,
                    scope: scope.inbox ? "direct-messages" : scope.direct ? "dm" : "forum",
                  },
                }),
                label: topic?.name,
                thread: {
                  source: "session",
                  closed: topic?.closed,
                  hidden: topic?.hidden,
                  observedAt: topic?.observedAt,
                },
              },
            ],
    });
  }
  const cache = createTelegramMessageCache({
    scope: resolveTelegramMessageCacheScope(
      resolveStorePath(currentConfig.session?.store, {
        agentId: resolveTelegramAccountOwnerAgentId({
          cfg: currentConfig,
          accountId: scope.accountId,
        }),
      }),
    ),
  });
  const messageId = readPositiveIntegerParam(params, "messageId");
  const before = readPositiveIntegerParam(params, "before");
  const after = readPositiveIntegerParam(params, "after");
  if (params.around != null) {
    throw new Error(
      "Telegram history supports messageId for an exact message, or before/after for paging.",
    );
  }
  if (messageId !== undefined && (before !== undefined || after !== undefined)) {
    throw new Error("Use messageId alone for an exact Telegram history read.");
  }
  const limit = Math.min(readPositiveIntegerParam(params, "limit") ?? 50, 100);
  assertCurrent();
  let result;
  if (messageId !== undefined) {
    const node = await cache.get({ ...scope, messageId: String(messageId) });
    const allowed = node && (await isTelegramHistoryNodeAllowed({ ...policy, node }));
    result = { messages: node && allowed ? [node] : [], hasMore: false };
  } else {
    const anchor = before ?? (after === undefined ? scope.currentMessageId : undefined);
    result = await readTelegramHistory({
      ...policy,
      cache,
      before: anchor === undefined ? undefined : String(anchor),
      after: after === undefined ? undefined : String(after),
      limit,
    });
  }
  await assertAllowed();
  return jsonResult({
    ok: true,
    chatId: scope.chatId,
    ...(scope.threadId !== undefined ? { threadId: scope.threadId } : {}),
    messages: result.messages.map((node) => ({
      messageId: node.messageId,
      sender: node.sender,
      senderId: node.senderId,
      senderUsername: node.senderUsername,
      timestamp: node.timestamp,
      body: node.body,
      mediaType: node.mediaType,
      mediaRef: node.mediaRef,
      replyToId: node.replyToId,
    })),
    hasMore: result.hasMore,
    oldestMessageId: result.messages[0]?.messageId,
    newestMessageId: result.messages.at(-1)?.messageId,
  });
}
