import type { ChannelGroupContext } from "openclaw/plugin-sdk/channel-contract";
import {
  resolveScopeRequireMention,
  resolveScopeToolsPolicy,
  type GroupToolPolicyConfig,
  type ScopeTree,
} from "openclaw/plugin-sdk/channel-policy";
import type { DiscordConfig } from "openclaw/plugin-sdk/config-contracts";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeAtHashSlug as normalizeDiscordSlug } from "openclaw/plugin-sdk/string-normalization-runtime";
import { resolveDiscordAccountConfig } from "./accounts.js";
import {
  findDiscordChannelPolicyKey,
  findDiscordGuildPolicyKey,
  getDiscordChannelName,
  getDiscordChannelPolicyBinding,
} from "./channel-policy-state.js";

function resolveDiscordGuildKey(
  guilds: DiscordConfig["guilds"],
  groupSpace?: string | null,
  accountId?: string | null,
): string | undefined {
  if (!guilds || Object.keys(guilds).length === 0) {
    return undefined;
  }
  const space = normalizeOptionalString(groupSpace) ?? "";
  if (space && guilds[space]) {
    return space;
  }
  const boundKey = findDiscordGuildPolicyKey(accountId, space);
  if (boundKey !== undefined && guilds[boundKey]) {
    return boundKey;
  }
  const normalized = normalizeDiscordSlug(space);
  if (normalized && guilds[normalized]) {
    return normalized;
  }
  if (normalized) {
    const match = Object.entries(guilds).find(
      ([, entry]) => normalizeDiscordSlug(entry?.slug ?? undefined) === normalized,
    );
    if (match) {
      return match[0];
    }
  }
  return guilds["*"] ? "*" : undefined;
}

function resolveDiscordChannelNameKey(
  channelEntries: NonNullable<DiscordConfig["guilds"]>[string]["channels"],
  groupChannel?: string | null,
): string | undefined {
  const channelSlug = normalizeDiscordSlug(groupChannel);
  if (!channelEntries || !channelSlug) {
    return undefined;
  }
  if (channelEntries[channelSlug]) {
    return channelSlug;
  }
  return channelEntries[`#${channelSlug}`] ? `#${channelSlug}` : undefined;
}

function resolveDiscordPolicyScope(params: ChannelGroupContext): {
  tree: ScopeTree;
  path: string[];
} {
  const guilds =
    (params.accountId
      ? resolveDiscordAccountConfig(params.cfg, params.accountId)?.guilds
      : undefined) ?? params.cfg.channels?.discord?.guilds;
  const guildKey = resolveDiscordGuildKey(guilds, params.groupSpace, params.accountId);
  const guild = guildKey ? guilds?.[guildKey] : undefined;
  if (!guildKey || !guild) {
    return { tree: { scopes: {} }, path: [] };
  }
  const channels = guild.channels;
  const findIdKey = (id?: string | null) => {
    if (!id) {
      return undefined;
    }
    if (channels?.[id]) {
      return id;
    }
    const boundKey = findDiscordChannelPolicyKey(params.accountId, guildKey, id);
    return boundKey !== undefined && channels?.[boundKey] ? boundKey : undefined;
  };
  // A thread's own entry wins, then its parent channel's, then an unresolved name key.
  let channelKey = findIdKey(params.groupId) ?? findIdKey(params.groupParentId);
  if (channelKey === undefined) {
    // Members choose a thread's title, so it never selects a name key; its parent's name does,
    // as on ingress.
    const channelName = params.groupParentId
      ? getDiscordChannelName(params.groupParentId)
      : params.groupChannel;
    const nameKey = resolveDiscordChannelNameKey(channels, channelName);
    channelKey =
      nameKey !== undefined &&
      getDiscordChannelPolicyBinding(params.accountId, guildKey, nameKey) === undefined
        ? nameKey
        : undefined;
  }
  const channel = channelKey !== undefined ? channels?.[channelKey] : undefined;
  return {
    tree: { scopes: { guild, ...(channel ? { channel } : {}) } },
    path: channel ? ["guild", "channel"] : ["guild"],
  };
}

export function resolveDiscordGroupRequireMention(params: ChannelGroupContext): boolean {
  return resolveScopeRequireMention(resolveDiscordPolicyScope(params));
}

export function resolveDiscordGroupToolPolicy(
  params: ChannelGroupContext,
): GroupToolPolicyConfig | undefined {
  const scope = resolveDiscordPolicyScope(params);
  return resolveScopeToolsPolicy({
    ...scope,
    senderPolicyMode: params.senderPolicyMode,
    senderId: params.senderId,
    senderName: params.senderName,
    senderUsername: params.senderUsername,
    senderE164: params.senderE164,
  });
}
