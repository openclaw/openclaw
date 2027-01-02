import {
  buildChannelGroupsScopeTree,
  resolveScopeRequireMention,
  resolveScopeToolsPolicy,
  type GroupToolPolicyConfig,
} from "openclaw/plugin-sdk/channel-policy";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveMergedWhatsAppAccountConfig } from "./account-config.js";
import { resolveDefaultWhatsAppAccountId } from "./account-ids.js";
import { resolveWhatsAppPhoneTarget } from "./normalize-target.js";

type WhatsAppGroupContext = {
  cfg: OpenClawConfig;
  accountId?: string | null;
  groupId?: string | null;
  senderPolicyMode?: "always" | "never";
  senderId?: string | null;
  senderAliases?: readonly string[];
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
};

function resolveScopePath(params: WhatsAppGroupContext) {
  return params.groupId ? [params.groupId] : [];
}

export function resolveWhatsAppGroupSystemPrompt(
  params: WhatsAppGroupContext & { chatType: string },
): string | undefined {
  const { cfg, chatType, groupId } = params;
  if (!groupId || (chatType !== "group" && chatType !== "direct")) {
    return undefined;
  }
  const account = resolveMergedWhatsAppAccountConfig({
    cfg,
    accountId: params.accountId?.trim() || resolveDefaultWhatsAppAccountId(cfg),
  });
  const chats = chatType === "group" ? account.groups : account.direct;
  const chatId = chatType === "group" ? groupId : (resolveWhatsAppPhoneTarget(groupId) ?? groupId);
  const prompt = chats?.[chatId]?.systemPrompt ?? chats?.["*"]?.systemPrompt;
  return prompt?.trim() || undefined;
}

export function resolveWhatsAppGroupRequireMention(params: WhatsAppGroupContext): boolean {
  return resolveScopeRequireMention({
    tree: buildChannelGroupsScopeTree(params.cfg, "whatsapp", params.accountId),
    path: resolveScopePath(params),
  });
}

export function resolveWhatsAppGroupToolPolicy(
  params: WhatsAppGroupContext,
): GroupToolPolicyConfig | undefined {
  return resolveScopeToolsPolicy({
    ...params,
    tree: buildChannelGroupsScopeTree(params.cfg, "whatsapp", params.accountId),
    path: resolveScopePath(params),
    messageProvider: "whatsapp",
  });
}
