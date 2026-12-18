import type { Message } from "grammy/types";
import { resolveChannelGroupPolicy } from "openclaw/plugin-sdk/channel-policy";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTelegramDmAllow } from "./access-groups.js";
import { mergeTelegramAccountConfig } from "./account-config.js";
import {
  resolveTelegramGroupAllowFromContext,
  resolveTelegramMessageThreadSpec,
} from "./bot/helpers.js";
import {
  evaluateTelegramGroupBaseAccess,
  evaluateTelegramGroupPolicyAccess,
} from "./group-access.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import { resolveTelegramCommandIngressAuthorization } from "./ingress.js";

function extractUpdateSenderFacts(update: unknown) {
  if (!update || typeof update !== "object") {
    return null;
  }
  const root = update as Record<string, unknown>;
  let message: Message | undefined;
  for (const key of ["message", "edited_message", "channel_post", "edited_channel_post"] as const) {
    const candidate = root[key];
    if (candidate && typeof candidate === "object") {
      message = candidate as Message;
      break;
    }
  }
  let from = message?.from;
  let buttonTap = false;
  if (!message) {
    const callback = root.callback_query;
    if (callback && typeof callback === "object") {
      const cb = callback as Record<string, unknown>;
      const sender = cb.from;
      const msg = cb.message;
      if (sender && typeof sender === "object" && msg && typeof msg === "object") {
        message = msg as Message;
        from = sender as Message["from"];
        buttonTap = true;
      }
    }
  }
  const chat = message?.chat;
  if (!message || typeof chat?.id !== "number" || typeof from?.id !== "number") {
    return null;
  }
  const chatType = typeof chat.type === "string" ? chat.type : "private";
  return {
    senderId: String(from.id),
    chatId: chat.id,
    isGroup: chatType !== "private",
    chatType,
    buttonTap,
    message,
  };
}

/** The chat and message a spooled message or button tap came from. */
export function readTelegramSpooledUpdateChat(update: unknown) {
  const facts = extractUpdateSenderFacts(update);
  if (!facts) {
    return null;
  }
  const chatType =
    facts.chatType === "private" ? "direct" : facts.chatType === "channel" ? "channel" : "group";
  return { chatId: facts.chatId, chatType, buttonTap: facts.buttonTap, message: facts.message };
}

export function isTelegramAmbientSpooledUpdate(update: unknown): boolean {
  if (!update || typeof update !== "object") {
    return false;
  }
  const root = update as Record<string, unknown>;
  return (
    root.message_reaction != null ||
    root.message_reaction_count != null ||
    root.chat_member != null ||
    root.my_chat_member != null ||
    root.chat_join_request != null ||
    root.chat_boost != null ||
    root.removed_chat_boost != null
  );
}

export type TelegramSupersedeAuthContext = {
  cfg: OpenClawConfig;
  accountId: string;
  botUsername?: string;
};

export async function isTelegramSpooledUpdateSenderAuthorized(
  update: unknown,
  auth: TelegramSupersedeAuthContext,
): Promise<boolean> {
  const facts = extractUpdateSenderFacts(update);
  if (!facts) {
    return false;
  }
  const accountCfg = mergeTelegramAccountConfig(auth.cfg, auth.accountId);
  const dmPolicy = accountCfg.dmPolicy ?? "pairing";
  const allowFrom = accountCfg.allowFrom;
  const groupAllowFrom = accountCfg.groupAllowFrom ?? accountCfg.allowFrom;
  const threadSpec = resolveTelegramMessageThreadSpec(facts.message);
  const groupAllowContext = await resolveTelegramGroupAllowFromContext({
    cfg: auth.cfg,
    chatId: facts.chatId,
    accountId: auth.accountId,
    dmPolicy,
    allowFrom,
    senderId: facts.senderId,
    isGroup: facts.isGroup,
    threadSpec,
    groupAllowFrom,
    resolveTelegramGroupConfig: (chatId, messageThreadId, cfg) => {
      const telegramCfg = mergeTelegramAccountConfig(cfg, auth.accountId);
      return resolveTelegramScopedGroupConfig(telegramCfg, chatId, messageThreadId);
    },
  });

  const { resolvedThreadId, storeAllowFrom, groupAllowOverride, effectiveGroupAllow } =
    groupAllowContext;
  const baseAccess = evaluateTelegramGroupBaseAccess({
    groupConfig: groupAllowContext.groupConfig,
    topicConfig: groupAllowContext.topicConfig,
    hasGroupAllowOverride: groupAllowContext.hasGroupAllowOverride,
    effectiveGroupAllow,
    senderId: facts.senderId,
    enforceAllowOverride: true,
    requireSenderForAllowOverride: true,
  });
  if (!baseAccess.allowed) {
    return false;
  }

  const policyAccess = evaluateTelegramGroupPolicyAccess({
    isGroup: facts.isGroup,
    chatId: facts.chatId,
    cfg: auth.cfg,
    telegramCfg: accountCfg,
    groupConfig: groupAllowContext.groupConfig,
    topicConfig: groupAllowContext.topicConfig,
    effectiveGroupAllow,
    senderId: facts.senderId,
    resolveGroupPolicy: (chatId, cfg) =>
      resolveChannelGroupPolicy({
        cfg,
        channel: "telegram",
        accountId: auth.accountId,
        groupId: String(chatId),
      }),
    enforceAllowlistAuthorization: false,
    allowEmptyAllowlistEntries: true,
  });
  if (!policyAccess.allowed) {
    return false;
  }

  const dmAllow = await resolveTelegramDmAllow({
    cfg: auth.cfg,
    groupAllowOverride,
    allowFrom,
    accountId: auth.accountId,
    senderId: facts.senderId,
    storeAllowFrom: facts.isGroup ? [] : storeAllowFrom,
    dmPolicy,
  });

  const gate = await resolveTelegramCommandIngressAuthorization({
    accountId: auth.accountId,
    cfg: auth.cfg,
    dmPolicy,
    isGroup: facts.isGroup,
    chatId: facts.chatId,
    ...(resolvedThreadId !== undefined ? { resolvedThreadId } : {}),
    senderId: facts.senderId,
    effectiveDmAllow: dmAllow.effectiveAllow,
    effectiveGroupAllow,
    eventKind: "message",
    allowTextCommands: true,
    hasControlCommand: true,
    modeWhenAccessGroupsOff: "allow",
    includeDmAllowForGroupCommands: false,
  });
  return gate.authorized;
}
