import type { Message } from "grammy/types";
import { firstDefined } from "openclaw/plugin-sdk/allow-from";
import { resolveChannelGroupPolicy } from "openclaw/plugin-sdk/channel-policy";
import { hasControlCommand } from "openclaw/plugin-sdk/command-detection";
import type { OpenClawConfig, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  expandTelegramAllowFromWithAccessGroups,
  resolveTelegramDmAllow,
} from "./access-groups.js";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { normalizeAllowFrom, resolveTelegramEffectiveDmPolicy } from "./bot-access.js";
import { getTelegramTextParts, resolveTelegramGroupAllowFromContext } from "./bot/helpers.js";
import {
  evaluateTelegramGroupBaseAccess,
  evaluateTelegramGroupPolicyAccess,
} from "./group-access.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import { decideTelegramDmAccess, resolveTelegramCommandIngressAuthorization } from "./ingress.js";
import {
  isTelegramMessageFromCurrentBot,
  type TelegramCachedMessageNode,
} from "./message-cache-codec.js";
import type { TelegramMessageCache } from "./message-cache.js";

type TelegramHistoryScope = {
  cfg: OpenClawConfig;
  accountId: string;
  chatId: string | number;
  threadId?: number;
  botUserId?: number;
  assertCurrent?: () => void;
};

function resolveTelegramHistoryPolicy(params: TelegramHistoryScope) {
  const getConfig = createRuntimeConfigReader(params.cfg);
  const cfg = getConfig();
  return {
    cfg,
    assertCurrent: () => {
      params.assertCurrent?.();
      if (getConfig() !== cfg) {
        throw new Error(
          "Telegram history policy changed during the read; retry with current permissions.",
        );
      }
    },
  };
}

export async function isTelegramHistoryNodeAllowed(
  params: TelegramHistoryScope & { node: TelegramCachedMessageNode },
): Promise<boolean> {
  params.assertCurrent?.();
  const { node } = params;
  const msg = node.sourceMessage;
  if (
    node.historyEligible !== true ||
    (msg.chat.type !== "group" && msg.chat.type !== "supergroup") ||
    node.threadBinding?.threadSpec.scope === "dm" ||
    node.threadBinding?.threadSpec.scope === "direct-messages" ||
    String(msg.chat.id) !== String(params.chatId) ||
    node.threadId !== (params.threadId === undefined ? undefined : String(params.threadId))
  ) {
    return false;
  }
  return await isTelegramHistorySenderAllowed({
    ...params,
    senderId: msg.from?.id == null ? "" : String(msg.from.id),
    message: msg,
  });
}

// A delegated listing can outlive the sender's admission. Use the same
// topic overrides and current pairing records as inbound DMs, without issuing a challenge.
export async function assertTelegramDmListingAllowed(
  params: TelegramHistoryScope & { senderId: string; telegramCfg: TelegramAccountConfig },
) {
  const { cfg, accountId, chatId, threadId, senderId, telegramCfg } = params;
  const context = await resolveTelegramGroupAllowFromContext({
    cfg,
    accountId,
    chatId,
    senderId,
    isGroup: false,
    messageThreadId: threadId,
    dmPolicy: telegramCfg.dmPolicy,
    allowFrom: telegramCfg.allowFrom,
    resolveTelegramGroupConfig: (id, topic) =>
      resolveTelegramScopedGroupConfig(telegramCfg, id, topic),
  });
  params.assertCurrent?.();
  const base = evaluateTelegramGroupBaseAccess({
    ...context,
    senderId,
    enforceAllowOverride: true,
    requireSenderForAllowOverride: true,
  });
  const blocked = "The Telegram DM policy blocks this chat. Try an enabled conversation.";
  if (!base.allowed) {
    if (base.reason === "group-disabled") {
      throw new Error("This Telegram chat is disabled. Try an enabled conversation.");
    }
    if (base.reason === "topic-disabled") {
      throw new Error("This private Telegram topic is disabled. Switch to an enabled topic.");
    }
    throw new Error(blocked);
  }
  const dmPolicy = resolveTelegramEffectiveDmPolicy({
    isGroup: false,
    groupConfig: context.groupConfig,
    dmPolicy: telegramCfg.dmPolicy,
  });
  const { effectiveAllow } = await resolveTelegramDmAllow({
    cfg,
    accountId,
    senderId,
    allowFrom: telegramCfg.allowFrom,
    groupAllowOverride: context.groupAllowOverride,
    storeAllowFrom: context.storeAllowFrom,
    dmPolicy,
  });
  params.assertCurrent?.();
  const access = await decideTelegramDmAccess(
    { accountId, dmPolicy, effectiveDmAllow: effectiveAllow },
    senderId,
  );
  if (access.decision !== "allow") {
    throw new Error(blocked);
  }
}

export async function isTelegramHistorySenderAllowed(
  params: TelegramHistoryScope & { senderId: string; message?: Message },
): Promise<boolean> {
  params.assertCurrent?.();
  const { cfg, assertCurrent } = resolveTelegramHistoryPolicy(params);
  const telegramCfg = mergeTelegramAccountConfig(cfg, params.accountId);
  if (
    !cfg.channels?.telegram ||
    cfg.channels.telegram.enabled === false ||
    telegramCfg.enabled === false
  ) {
    return false;
  }
  const { groupConfig, topicConfig } = resolveTelegramScopedGroupConfig(
    telegramCfg,
    params.chatId,
    params.threadId,
  );
  const ownBot =
    params.message !== undefined &&
    params.botUserId !== undefined &&
    isTelegramMessageFromCurrentBot(params.message, params.botUserId);
  const senderId = params.senderId;
  const groupAllowOverride = firstDefined(topicConfig?.allowFrom, groupConfig?.allowFrom);
  const effectiveGroupAllow = normalizeAllowFrom(
    await expandTelegramAllowFromWithAccessGroups({
      cfg,
      accountId: params.accountId,
      senderId,
      allowFrom: groupAllowOverride ?? telegramCfg.groupAllowFrom ?? telegramCfg.allowFrom,
    }),
  );
  assertCurrent();
  if (
    !evaluateTelegramGroupBaseAccess({
      groupConfig,
      topicConfig,
      hasGroupAllowOverride: groupAllowOverride !== undefined,
      effectiveGroupAllow,
      senderId,
      enforceAllowOverride: !ownBot,
      requireSenderForAllowOverride: true,
    }).allowed
  ) {
    return false;
  }
  const text = params.message && getTelegramTextParts(params.message);
  const isCommand =
    !ownBot &&
    text !== undefined &&
    (hasControlCommand(text.text, cfg) ||
      text.entities.some((entity) => entity.type === "bot_command" && entity.offset === 0));
  const commandAccess = isCommand
    ? await resolveTelegramCommandIngressAuthorization({
        accountId: params.accountId,
        cfg,
        dmPolicy: "pairing",
        isGroup: true,
        chatId: params.chatId,
        resolvedThreadId: params.threadId,
        senderId: senderId ?? "",
        effectiveGroupAllow,
        eventKind: "message",
        allowTextCommands: true,
        hasControlCommand: true,
        modeWhenAccessGroupsOff: "allow",
        includeDmAllowForGroupCommands: false,
      })
    : undefined;
  assertCurrent();
  if (commandAccess && !commandAccess.authorized) {
    return false;
  }
  return evaluateTelegramGroupPolicyAccess({
    isGroup: true,
    chatId: params.chatId,
    cfg,
    telegramCfg,
    groupConfig,
    topicConfig,
    effectiveGroupAllow,
    senderId,
    resolveGroupPolicy: (chatId, currentCfg) =>
      resolveChannelGroupPolicy({
        cfg: currentCfg,
        channel: "telegram",
        accountId: params.accountId,
        groupId: String(chatId),
      }),
    enforceAllowlistAuthorization: !ownBot && !commandAccess?.authorizedByConfig,
    allowEmptyAllowlistEntries: false,
  }).allowed;
}

export async function readTelegramHistoryWindow(
  params: TelegramHistoryScope & {
    cache: TelegramMessageCache;
    before?: string;
    limit: number;
  },
): Promise<TelegramCachedMessageNode[]> {
  if (!Number.isSafeInteger(params.limit) || params.limit <= 0) {
    return [];
  }
  const { cfg, assertCurrent } = resolveTelegramHistoryPolicy(params);
  assertCurrent();
  const candidates = await params.cache.readHistoryWindow({
    accountId: params.accountId,
    chatId: params.chatId,
    threadId: params.threadId,
    before: params.before,
    limit: Math.max(256, params.limit),
  });
  assertCurrent();
  const messages: TelegramCachedMessageNode[] = [];
  for (let index = candidates.length - 1; index >= 0 && messages.length < params.limit; index--) {
    const node = candidates[index]!;
    const allowed = await isTelegramHistoryNodeAllowed({ ...params, cfg, node, assertCurrent });
    assertCurrent();
    if (allowed) {
      messages.push(node);
    }
  }
  messages.reverse();
  return messages;
}

export async function readTelegramHistory(
  params: TelegramHistoryScope & {
    cache: TelegramMessageCache;
    before?: string;
    after?: string;
    limit: number;
  },
): Promise<{ messages: TelegramCachedMessageNode[]; hasMore: boolean }> {
  if (params.limit <= 0) {
    return { messages: [], hasMore: false };
  }
  const { cfg, assertCurrent } = resolveTelegramHistoryPolicy(params);
  const ascending = params.after !== undefined && params.before === undefined;
  let before = params.before;
  let after = params.after;
  const messages: TelegramCachedMessageNode[] = [];
  while (messages.length <= params.limit) {
    const page = await params.cache.readHistory({
      accountId: params.accountId,
      chatId: params.chatId,
      threadId: params.threadId,
      before,
      after,
      limit: Math.min(100, params.limit + 1),
    });
    const candidates = ascending ? page.messages : page.messages.toReversed();
    for (const node of candidates) {
      const allowed = await isTelegramHistoryNodeAllowed({ ...params, cfg, node, assertCurrent });
      if (allowed) {
        messages.push(node);
        if (messages.length > params.limit) {
          break;
        }
      }
    }
    if (!page.hasMore || page.messages.length === 0) {
      break;
    }
    if (ascending) {
      after = page.messages.at(-1)!.messageId;
    } else {
      before = page.messages[0]!.messageId;
    }
  }
  const hasMore = messages.length > params.limit;
  if (hasMore) {
    messages.pop();
  }
  if (!ascending) {
    messages.reverse();
  }
  assertCurrent();
  return { messages, hasMore };
}
