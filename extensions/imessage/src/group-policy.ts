import type { ChannelGroupContext } from "openclaw/plugin-sdk/channel-contract";
import {
  buildChannelGroupsScopeTree,
  resolveChannelGroupPolicy,
  resolveScopeRequireMention,
  resolveScopeToolsPolicy,
  type GroupToolPolicyConfig,
} from "openclaw/plugin-sdk/channel-policy";
import { resolveDefaultIMessageAccountId } from "./accounts.js";

function resolveScopePath(params: ChannelGroupContext) {
  return params.groupId ? [params.groupId] : [];
}

export function resolveIMessageGroupRequireMention(params: ChannelGroupContext): boolean {
  return resolveScopeRequireMention({
    tree: buildChannelGroupsScopeTree(params.cfg, "imessage", params.accountId),
    path: resolveScopePath(params),
  });
}

export function resolveIMessageGroupToolPolicy(
  params: ChannelGroupContext,
): GroupToolPolicyConfig | undefined {
  return resolveScopeToolsPolicy({
    ...params,
    tree: buildChannelGroupsScopeTree(params.cfg, "imessage", params.accountId),
    path: resolveScopePath(params),
    messageProvider: "imessage",
  });
}

export function resolveIMessageGroupSystemPrompt(
  params: ChannelGroupContext & { chatType: string },
): string | undefined {
  const { cfg, chatType, groupId } = params;
  if (chatType !== "group" || !groupId) {
    return undefined;
  }
  const policy: {
    groupConfig?: Readonly<Record<string, unknown>>;
    defaultConfig?: Readonly<Record<string, unknown>>;
  } = resolveChannelGroupPolicy({
    cfg,
    channel: "imessage",
    accountId: params.accountId ?? resolveDefaultIMessageAccountId(cfg),
    groupId,
  });
  const prompt = policy.groupConfig?.systemPrompt ?? policy.defaultConfig?.systemPrompt;
  return typeof prompt === "string" ? prompt.trim() || undefined : undefined;
}
