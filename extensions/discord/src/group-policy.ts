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
  getDiscordChannelPolicyBinding,
  isDiscordChannelPolicyKeyMatched,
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

function resolveDiscordGuild(params: ChannelGroupContext) {
  const guilds =
    (params.accountId
      ? resolveDiscordAccountConfig(params.cfg, params.accountId)?.guilds
      : undefined) ?? params.cfg.channels?.discord?.guilds;
  const guildKey = resolveDiscordGuildKey(guilds, params.groupSpace, params.accountId);
  const guild = guildKey ? guilds?.[guildKey] : undefined;
  return guildKey && guild ? { guildKey, guild } : undefined;
}

export function listDiscordChannelNameKeys(params: ChannelGroupContext): string[] {
  const match = resolveDiscordGuild(params);
  if (!match) {
    return [];
  }
  // A key startup matched to a channel says which channel it means. Any other can be this one's.
  return Object.keys(match.guild.channels ?? {}).filter(
    (key) => !isDiscordChannelPolicyKeyMatched(params.accountId, match.guildKey, key),
  );
}

function resolveDiscordPolicyScope(params: ChannelGroupContext): {
  tree: ScopeTree;
  path: string[];
} {
  const match = resolveDiscordGuild(params);
  if (!match) {
    return { tree: { scopes: {} }, path: [] };
  }
  const { guildKey, guild } = match;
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
    const nameKey = resolveDiscordChannelNameKey(channels, params.groupChannel);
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
