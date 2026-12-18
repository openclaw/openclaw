import { normalizeAccountId } from "openclaw/plugin-sdk/account-resolution";
import type { ChannelGroupContext } from "openclaw/plugin-sdk/channel-contract";
import {
  resolveScopeRequireMention,
  resolveScopeToolsPolicy,
  type GroupToolPolicyBySenderConfig,
  type GroupToolPolicyConfig,
  type ScopeNode,
  type ScopeTree,
} from "openclaw/plugin-sdk/channel-policy";
import { buildChannelKeyCandidates } from "openclaw/plugin-sdk/channel-targets";
import { normalizeHyphenSlug } from "openclaw/plugin-sdk/string-normalization-runtime";
import {
  mergeSlackAccountConfig,
  resolveDefaultSlackAccountId,
  type ResolvedSlackAccount,
} from "./accounts.js";
import { getSlackChannelPolicyKeys } from "./channel-policy-state.js";
import { getSlackInstallationKind } from "./installation-identity-state.js";
import { parseSlackTarget } from "./target-parsing.js";

type SlackChannelPolicyEntry = {
  requireMention?: boolean;
  tools?: GroupToolPolicyConfig;
  toolsBySender?: GroupToolPolicyBySenderConfig;
};

export function hasPotentialSlackNamedPolicy(params: {
  channels: ResolvedSlackAccount["config"]["channels"];
  allowNameMatching?: boolean;
  decision: "allow" | "deny";
}): boolean {
  if (params.allowNameMatching !== true) {
    return false;
  }
  return Object.entries(params.channels ?? {}).some(([key, entry]) => {
    if (entry == null || key === "*") {
      return false;
    }
    const named = !/^(?:channel:)?[CDG][A-Z0-9]+$/i.test(key);
    const entryAllows = entry.enabled !== false;
    return named && (params.decision === "allow" ? entryAllows : !entryAllows);
  });
}

export function buildSlackChannelIdCandidates(
  channelId: string | null | undefined,
  teamId?: string | null,
  options?: { allowUnscoped?: boolean },
): string[] {
  const trimmedId = channelId?.trim();
  if (!trimmedId) {
    return [];
  }
  const lowercaseId = trimmedId.toLowerCase();
  const uppercaseId = trimmedId.toUpperCase();
  const exactTeamId = teamId || undefined;
  const lowercaseTeamId = exactTeamId?.toLowerCase();
  const uppercaseTeamId = exactTeamId?.toUpperCase();
  const scopedCandidates = buildChannelKeyCandidates(
    exactTeamId ? `team:${exactTeamId}:channel:${trimmedId}` : undefined,
    lowercaseTeamId ? `team:${lowercaseTeamId}:channel:${lowercaseId}` : undefined,
    uppercaseTeamId ? `team:${uppercaseTeamId}:channel:${uppercaseId}` : undefined,
  );
  if (exactTeamId && options?.allowUnscoped !== true) {
    return scopedCandidates;
  }
  return buildChannelKeyCandidates(
    ...scopedCandidates,
    trimmedId,
    lowercaseId,
    uppercaseId,
    `channel:${trimmedId}`,
    `channel:${lowercaseId}`,
    `channel:${uppercaseId}`,
  );
}

export function buildSlackChannelPolicyScope<T extends ScopeNode>(params: {
  channels?: Record<string, T>;
  candidates: readonly string[];
}) {
  const channels: Record<string, T> = params.channels ?? {};
  const tree: ScopeTree = { scopes: channels };
  const matchKey =
    params.candidates.find(
      (candidate) => candidate !== "*" && Object.hasOwn(tree.scopes, candidate),
    ) ?? (Object.hasOwn(tree.scopes, "*") ? "*" : undefined);
  const matchSource: "direct" | "wildcard" | undefined =
    matchKey === undefined ? undefined : matchKey === "*" ? "wildcard" : "direct";
  return {
    tree,
    path: matchKey ? [matchKey] : [],
    entry: matchKey ? channels[matchKey] : undefined,
    wildcardEntry: channels["*"],
    matchKey,
    matchSource,
  };
}

function resolveSlackGroupPolicyScope(params: ChannelGroupContext) {
  const accountId = normalizeAccountId(
    params.accountId ?? resolveDefaultSlackAccountId(params.cfg),
  );
  const slack = mergeSlackAccountConfig(params.cfg, accountId);
  const channels = slack.channels as Record<string, SlackChannelPolicyEntry> | undefined;
  const channelName =
    slack.dangerouslyAllowNameMatching === true
      ? params.groupChannel?.replace(/^#/, "")
      : undefined;
  const allowUnscoped = getSlackInstallationKind(accountId) !== "enterprise";
  let channelId = params.groupId;
  let teamId = params.groupSpace;
  const groupId = params.groupId?.trim();
  if (groupId && /^team:/i.test(groupId)) {
    try {
      const target = parseSlackTarget(groupId);
      if (target?.kind === "channel" && target.teamId) {
        channelId = target.id;
        teamId = target.teamId;
      }
    } catch {}
  }
  const candidates = buildChannelKeyCandidates(
    ...buildSlackChannelIdCandidates(channelId, teamId, { allowUnscoped }),
    ...getSlackChannelPolicyKeys(accountId, channelId),
    channelName ? `#${channelName}` : undefined,
    channelName,
    normalizeHyphenSlug(channelName),
  );
  return buildSlackChannelPolicyScope({ channels, candidates });
}

export function resolveSlackGroupRequireMention(params: ChannelGroupContext): boolean {
  return resolveScopeRequireMention(resolveSlackGroupPolicyScope(params));
}

export function resolveSlackGroupToolSenderKeys(params: ChannelGroupContext): string[] {
  return Object.keys(resolveSlackGroupPolicyScope(params).entry?.toolsBySender ?? {});
}

function hasSenderIdRule(
  policies: GroupToolPolicyBySenderConfig | undefined,
  senderId: string | null | undefined,
): boolean {
  if (!senderId || !policies) {
    return false;
  }
  if (Object.hasOwn(policies, `id:${senderId}`)) {
    return true;
  }
  const id = senderId.trim().toLowerCase();
  return Object.keys(policies).some((key) => {
    const rule = key.trim().toLowerCase();
    return rule.startsWith("id:") && rule.slice(3).trim() === id;
  });
}

function resolveGroupTools(
  params: ChannelGroupContext,
  provider?: "slack",
): GroupToolPolicyConfig | undefined {
  const scope = resolveSlackGroupPolicyScope(params);
  return resolveScopeToolsPolicy({
    ...scope,
    messageProvider:
      provider &&
      params.senderPolicyMode !== "never" &&
      hasSenderIdRule(scope.entry?.toolsBySender, params.senderId)
        ? provider
        : undefined,
    senderPolicyMode: params.senderPolicyMode,
    senderId: params.senderId,
    senderName: params.senderName,
    senderUsername: params.senderUsername,
    senderE164: params.senderE164,
  });
}

export function resolveSlackGroupToolPolicy(
  params: ChannelGroupContext,
): GroupToolPolicyConfig | undefined {
  return resolveGroupTools(params);
}

export function resolveRegisteredSlackGroupToolPolicy(params: ChannelGroupContext) {
  return resolveGroupTools(params, "slack");
}
