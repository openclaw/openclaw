import {
  type AllowlistMatch,
  resolveAllowlistMatchByCandidates,
} from "openclaw/plugin-sdk/allow-from";
import type { InboundMentionPolicy } from "openclaw/plugin-sdk/channel-mention-gating";
import {
  buildChannelKeyCandidates,
  normalizeChannelSlug,
  resolveChannelEntryMatchWithFallback,
  resolveChannelMatchConfig,
  type ChannelMatchSource,
} from "openclaw/plugin-sdk/channel-targets";
import type { DiscordGuildEntry } from "openclaw/plugin-sdk/config-contracts";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isDiscordChannelIdKey, normalizeDiscordDisplaySlug } from "../channel-policy-state.js";
import type { Guild, User } from "../internal/discord.js";
import { formatDiscordUserTag } from "./format.js";

export { normalizeDiscordDisplaySlug } from "../channel-policy-state.js";

export type DiscordAllowList = {
  allowAll: boolean;
  ids: Set<string>;
  names: Set<string>;
};

type DiscordAllowListMatch = AllowlistMatch<"wildcard" | "id" | "name" | "tag">;

const DISCORD_OWNER_ALLOWLIST_PREFIXES = ["discord:", "user:", "pk:"];

type DiscordChannelOverrideConfig = Omit<
  NonNullable<DiscordGuildEntry["channels"]>[string],
  "tools" | "toolsBySender"
>;

export type DiscordGuildEntryResolved = Omit<
  DiscordGuildEntry,
  "tools" | "toolsBySender" | "channels"
> & {
  id?: string;
  channels?: Record<string, DiscordChannelOverrideConfig>;
};

export type DiscordChannelConfigResolved = DiscordChannelOverrideConfig & {
  allowed: boolean;
  matchKey?: string;
  matchSource?: ChannelMatchSource;
  nameRules?: DiscordChannelConfigResolved[];
};

export function normalizeDiscordAllowList(raw: string[] | undefined, prefixes: string[]) {
  if (!raw || raw.length === 0) {
    return null;
  }
  const ids = new Set<string>();
  const names = new Set<string>();
  const allowAll = raw.some((entry) => (normalizeOptionalString(entry) ?? "") === "*");
  for (const entry of raw) {
    const text = normalizeOptionalString(entry) ?? "";
    if (!text || text === "*") {
      continue;
    }
    const normalized = normalizeDiscordSlug(text);
    const maybeId = text.replace(/^<@!?/, "").replace(/>$/, "");
    if (/^\d+$/.test(maybeId)) {
      ids.add(maybeId);
      continue;
    }
    const prefix = prefixes.find((entryLocal) => text.startsWith(entryLocal));
    if (prefix) {
      const candidate = text.slice(prefix.length);
      if (candidate) {
        ids.add(candidate);
      }
      continue;
    }
    if (normalized) {
      names.add(normalized);
    }
  }
  return { allowAll, ids, names } satisfies DiscordAllowList;
}

export function normalizeDiscordSlug(value: string) {
  return normalizeChannelSlug(value);
}

export function allowListMatches(
  list: DiscordAllowList,
  candidate: { id?: string; name?: string; tag?: string },
  params?: { allowNameMatching?: boolean },
) {
  return resolveDiscordAllowListMatch({
    allowList: list,
    candidate,
    allowNameMatching: params?.allowNameMatching,
  }).allowed;
}

export function resolveDiscordAllowListMatch(params: {
  allowList: DiscordAllowList;
  candidate: { id?: string; name?: string; tag?: string };
  allowNameMatching?: boolean;
}): DiscordAllowListMatch {
  const { allowList, candidate } = params;
  if (allowList.allowAll) {
    return { allowed: true, matchKey: "*", matchSource: "wildcard" };
  }
  if (candidate.id && allowList.ids.has(candidate.id)) {
    return { allowed: true, matchKey: candidate.id, matchSource: "id" };
  }
  if (params.allowNameMatching === true) {
    for (const matchSource of ["name", "tag"] as const) {
      const value = candidate[matchSource];
      const matchKey = value ? normalizeDiscordSlug(value) : "";
      if (matchKey && allowList.names.has(matchKey)) {
        return { allowed: true, matchKey, matchSource };
      }
    }
  }
  return { allowed: false };
}

function resolveDiscordUserAllowed(params: {
  allowList?: string[];
  userId: string;
  userName?: string;
  userTag?: string;
  allowNameMatching?: boolean;
}) {
  const allowList = normalizeDiscordAllowList(params.allowList, ["discord:", "user:", "pk:"]);
  if (!allowList) {
    return true;
  }
  return allowListMatches(
    allowList,
    {
      id: params.userId,
      name: params.userName,
      tag: params.userTag,
    },
    { allowNameMatching: params.allowNameMatching },
  );
}

export function resolveDiscordMemberAllowed(params: {
  userAllowList?: string[];
  roleAllowList?: string[];
  memberRoleIds: string[];
  userId: string;
  userName?: string;
  userTag?: string;
  allowNameMatching?: boolean;
}) {
  const hasUserRestriction = Array.isArray(params.userAllowList) && params.userAllowList.length > 0;
  const hasRoleRestriction = Array.isArray(params.roleAllowList) && params.roleAllowList.length > 0;
  if (!hasUserRestriction && !hasRoleRestriction) {
    return true;
  }
  const userOk = hasUserRestriction
    ? resolveDiscordUserAllowed({
        ...params,
        allowList: params.userAllowList,
      })
    : false;
  const roles = hasRoleRestriction
    ? normalizeDiscordAllowList(params.roleAllowList, ["role:"])
    : null;
  const roleOk = Boolean(
    roles && (roles.allowAll || params.memberRoleIds.some((roleId) => roles.ids.has(roleId))),
  );
  return userOk || roleOk;
}

export function resolveDiscordMemberAccessState(params: {
  channelConfig?: DiscordChannelConfigResolved | null;
  guildInfo?: DiscordGuildEntryResolved | null;
  memberRoleIds: string[];
  sender: { id: string; name?: string; tag?: string };
  allowNameMatching?: boolean;
}) {
  const channelUsers = params.channelConfig?.users ?? params.guildInfo?.users;
  const channelRoles = params.channelConfig?.roles ?? params.guildInfo?.roles;
  const memberAllowed = (params.channelConfig?.nameRules ?? [params.channelConfig]).every((rule) =>
    resolveDiscordMemberAllowed({
      userAllowList: rule?.users ?? params.guildInfo?.users,
      roleAllowList: rule?.roles ?? params.guildInfo?.roles,
      memberRoleIds: params.memberRoleIds,
      userId: params.sender.id,
      userName: params.sender.name,
      userTag: params.sender.tag,
      allowNameMatching: params.allowNameMatching,
    }),
  );
  const hasAccessRestrictions =
    !memberAllowed ||
    (Array.isArray(channelUsers) && channelUsers.length > 0) ||
    (Array.isArray(channelRoles) && channelRoles.length > 0);
  return { channelUsers, channelRoles, hasAccessRestrictions, memberAllowed } as const;
}

export function resolveDiscordOwnerAllowFrom(params: {
  channelConfig?: DiscordChannelConfigResolved | null;
  guildInfo?: DiscordGuildEntryResolved | null;
  sender: { id: string; name?: string; tag?: string };
  allowNameMatching?: boolean;
}): string[] | undefined {
  const rawAllowList = params.channelConfig?.users ?? params.guildInfo?.users;
  if (!Array.isArray(rawAllowList) || rawAllowList.length === 0) {
    return undefined;
  }
  const allowList = normalizeDiscordAllowList(rawAllowList, ["discord:", "user:", "pk:"]);
  if (!allowList) {
    return undefined;
  }
  const match = resolveDiscordAllowListMatch({
    allowList,
    candidate: params.sender,
    allowNameMatching: params.allowNameMatching,
  });
  if (!match.allowed || !match.matchKey || match.matchKey === "*") {
    return undefined;
  }
  return [match.matchKey];
}

export function resolveDiscordOwnerAccess(params: {
  allowFrom?: string[];
  sender: { id: string; name?: string; tag?: string };
  allowNameMatching?: boolean;
}): {
  ownerAllowList: DiscordAllowList | null;
  ownerAllowed: boolean;
} {
  const ownerAllowList = normalizeDiscordAllowList(
    params.allowFrom?.filter((entry) => (normalizeOptionalString(entry) ?? "") !== "*"),
    DISCORD_OWNER_ALLOWLIST_PREFIXES,
  );
  return {
    ownerAllowList,
    ownerAllowed:
      ownerAllowList !== null &&
      allowListMatches(ownerAllowList, params.sender, {
        allowNameMatching: params.allowNameMatching,
      }),
  };
}

export function resolveDiscordCommandAuthorized(params: {
  isDirectMessage: boolean;
  allowFrom?: string[];
  guildInfo?: DiscordGuildEntryResolved | null;
  author: User;
  allowNameMatching?: boolean;
}) {
  if (!params.isDirectMessage) {
    return true;
  }
  return resolveDiscordUserAllowed({
    allowList: params.allowFrom,
    userId: params.author.id,
    userName: params.author.username,
    userTag: formatDiscordUserTag(params.author),
    allowNameMatching: params.allowNameMatching,
  });
}

export function resolveDiscordGuildEntry(params: {
  guild?: Pick<Guild, "id" | "name"> | null;
  guildId?: string | null;
  guildEntries?: Record<string, DiscordGuildEntryResolved>;
}): DiscordGuildEntryResolved | null {
  const guild = params.guild;
  const entries = params.guildEntries;
  const guildId = params.guildId?.trim() || guild?.id;
  if (!entries) {
    return null;
  }
  const byId = guildId ? entries[guildId] : undefined;
  if (byId) {
    return { ...byId, id: guildId };
  }
  if (!guild) {
    return null;
  }
  const slug = normalizeDiscordSlug(guild.name ?? "");
  // Names are resolved to IDs at policy load, never by the incoming display name.
  const wildcard = entries["*"];
  return wildcard ? { ...wildcard, id: guildId ?? guild.id, slug: slug || wildcard.slug } : null;
}

type DiscordChannelEntry = NonNullable<DiscordGuildEntryResolved["channels"]>[string];
type DiscordChannelScope = "channel" | "thread";

export function hasConfiguredDiscordChannels(
  channels: DiscordGuildEntryResolved["channels"] | undefined,
): channels is NonNullable<DiscordGuildEntryResolved["channels"]> {
  return Boolean(channels && Object.keys(channels).length > 0);
}

function resolveDiscordChannelConfigEntry(
  entry: DiscordChannelEntry,
): DiscordChannelConfigResolved {
  return {
    allowed: entry.enabled !== false,
    requireMention: entry.requireMention,
    requireMentionInBotThreads: entry.requireMentionInBotThreads,
    ignoreOtherMentions: entry.ignoreOtherMentions,
    skills: entry.skills,
    enabled: entry.enabled,
    users: entry.users,
    roles: entry.roles,
    systemPrompt: entry.systemPrompt,
    includeThreadStarter: entry.includeThreadStarter,
    autoThread: entry.autoThread,
    autoThreadName: entry.autoThreadName,
    autoArchiveDuration: entry.autoArchiveDuration,
  };
}

export function resolveDiscordChannelConfig(params: {
  guildInfo?: DiscordGuildEntryResolved | null;
  channelId: string;
  channelName?: string;
  channelSlug: string;
}): DiscordChannelConfigResolved | null {
  return resolveDiscordChannelConfigWithFallback({
    guildInfo: params.guildInfo,
    channelId: params.channelId,
    channelName: params.channelName,
    channelSlug: params.channelSlug,
  });
}

function listDiscordAccessNameKeys(name = ""): string[] {
  const fullName = normalizeDiscordDisplaySlug(name);
  return [normalizeDiscordSlug(name), name, fullName, `#${fullName}`, `#${name}`].filter(
    (key) => key && key !== "#" && key !== "*" && !isDiscordChannelIdKey(key),
  );
}

export function resolveDiscordChannelConfigWithFallback(params: {
  guildInfo?: DiscordGuildEntryResolved | null;
  channelId: string;
  channelName?: string;
  channelSlug: string;
  parentId?: string;
  parentName?: string;
  parentSlug?: string;
  scope?: DiscordChannelScope;
}): DiscordChannelConfigResolved | null {
  const {
    guildInfo,
    channelId,
    channelName,
    channelSlug,
    parentId,
    parentName,
    parentSlug,
    scope,
  } = params;
  const channels = guildInfo?.channels;
  if (!hasConfiguredDiscordChannels(channels)) {
    return null;
  }
  const name = channelName || channelSlug;
  const parent = parentName || parentSlug;
  const nameKeys = scope === "thread" ? [] : listDiscordAccessNameKeys(name);
  const parentNameKeys = listDiscordAccessNameKeys(parent);
  const resolveConfig = (keys: string[], parentKeys: string[] = []) =>
    resolveChannelMatchConfig(
      resolveChannelEntryMatchWithFallback({
        entries: channels,
        keys,
        parentKeys,
        wildcardKey: "*",
      }),
      resolveDiscordChannelConfigEntry,
    );
  const found = resolveConfig(
    buildChannelKeyCandidates(channelId, ...nameKeys),
    buildChannelKeyCandidates(parentId, ...parentNameKeys),
  );
  const [matchedName, matchedKeys] =
    found?.matchSource === "parent" ? [parent, parentNameKeys] : [name, nameKeys];
  const matchKey = found?.matchKey;
  if (!matchKey || !matchedName || !matchedKeys.includes(matchKey)) {
    return found ?? { allowed: false };
  }
  const usesOwnName = [matchedName, normalizeDiscordSlug(matchedName)].includes(
    matchKey.replace(/^#/, ""),
  );
  const config = usesOwnName ? found : resolveConfig([]);
  if (!config) {
    return { allowed: false };
  }
  const otherRules = [...new Set(matchedKeys)].flatMap((key) => {
    const entry = key !== config.matchKey && Object.hasOwn(channels, key) && channels[key];
    return entry ? [resolveDiscordChannelConfigEntry(entry)] : [];
  });
  if (otherRules.length === 0) {
    return config;
  }
  const nameRules = [config, ...otherRules];
  return nameRules.every((rule) => rule.allowed)
    ? { ...config, nameRules }
    : { ...config, allowed: false, enabled: false, nameRules };
}

type DiscordMentionPolicyParams = {
  isGuildMessage: boolean;
  isThread: boolean;
  botId?: string | null;
  threadOwnerId?: string | null;
  channelConfig?: DiscordChannelConfigResolved | null;
  guildInfo?: DiscordGuildEntryResolved | null;
  isAutoThreadOwnedByBot?: boolean;
};

export function resolveDiscordShouldRequireMention(params: DiscordMentionPolicyParams): boolean {
  return resolveDiscordMentionPolicy(params).requireMention;
}

export function resolveDiscordMentionPolicy(params: DiscordMentionPolicyParams): Pick<
  InboundMentionPolicy,
  "requireMention" | "allowedImplicitMentionKinds"
> & {
  source: "channel" | "guild" | "default" | "autoThread" | "direct";
  setting: "requireMention" | "requireMentionInBotThreads";
} {
  const botId = params.botId?.trim();
  const threadOwnerId = params.threadOwnerId?.trim();
  const isBotOwnedThread = Boolean(
    params.isGuildMessage &&
    (params.isAutoThreadOwnedByBot === true ||
      (params.isThread && botId && threadOwnerId === botId)),
  );
  const isAutoThreadOwnedByBot =
    params.isAutoThreadOwnedByBot ?? (isBotOwnedThread && params.channelConfig?.autoThread);
  const requireMentionInBotThreads = isBotOwnedThread
    ? (params.channelConfig?.requireMentionInBotThreads ??
      params.guildInfo?.requireMentionInBotThreads)
    : undefined;
  const setting =
    requireMentionInBotThreads !== undefined ? "requireMentionInBotThreads" : "requireMention";
  const bypass =
    requireMentionInBotThreads === undefined && (!params.isGuildMessage || isAutoThreadOwnedByBot);
  const source = bypass
    ? params.isGuildMessage
      ? "autoThread"
      : "direct"
    : params.channelConfig?.[setting] !== undefined
      ? "channel"
      : params.guildInfo?.[setting] !== undefined
        ? "guild"
        : "default";
  return {
    requireMention: bypass
      ? false
      : (params.channelConfig?.[setting] ?? params.guildInfo?.[setting] ?? true),
    allowedImplicitMentionKinds: requireMentionInBotThreads === true ? ["native"] : undefined,
    setting,
    source,
  };
}

export function isDiscordGroupAllowedByPolicy(params: {
  groupPolicy: "open" | "disabled" | "allowlist";
  guildAllowlisted: boolean;
  channelAllowlistConfigured: boolean;
  channelAllowed: boolean;
}): boolean {
  if (params.groupPolicy === "allowlist" && !params.guildAllowlisted) {
    return false;
  }
  if (params.groupPolicy === "disabled") {
    return false;
  }
  return (
    params.groupPolicy !== "allowlist" ||
    !params.channelAllowlistConfigured ||
    params.channelAllowed
  );
}

export function resolveDiscordChannelPolicyCommandAuthorizer(params: {
  groupPolicy: "open" | "disabled" | "allowlist";
  guildInfo?: DiscordGuildEntryResolved | null;
  channelConfig?: DiscordChannelConfigResolved | null;
}) {
  const channelAllowlistConfigured = hasConfiguredDiscordChannels(params.guildInfo?.channels);
  return {
    configured:
      params.groupPolicy === "allowlist" &&
      (Boolean(params.guildInfo) || channelAllowlistConfigured),
    allowed: isDiscordGroupAllowedByPolicy({
      groupPolicy: params.groupPolicy,
      guildAllowlisted: Boolean(params.guildInfo),
      channelAllowlistConfigured,
      channelAllowed: params.channelConfig?.allowed !== false,
    }),
  } as const;
}

export function resolveGroupDmAllow(params: {
  channels?: string[];
  channelId: string;
  channelName?: string;
  channelSlug: string;
}) {
  const { channels, channelId, channelName, channelSlug } = params;
  if (!channels || channels.length === 0) {
    return true;
  }
  return resolveAllowlistMatchByCandidates({
    allowList: channels.map((entry) => normalizeDiscordSlug(entry)),
    candidates: [
      { value: normalizeDiscordSlug(channelId), source: "id" },
      { value: channelSlug, source: "slug" },
      { value: channelName ? normalizeDiscordSlug(channelName) : undefined, source: "name" },
    ],
  }).allowed;
}

export function shouldEmitDiscordReactionNotification(params: {
  mode?: "off" | "own" | "all" | "allowlist";
  botId?: string;
  messageAuthorId?: string;
  userId: string;
  userName?: string;
  userTag?: string;
  channelConfig?: DiscordChannelConfigResolved | null;
  guildInfo?: DiscordGuildEntryResolved | null;
  memberRoleIds?: string[];
  allowNameMatching?: boolean;
}) {
  const mode = params.mode ?? "own";
  if (mode === "off") {
    return false;
  }
  const { hasAccessRestrictions, memberAllowed } = resolveDiscordMemberAccessState({
    channelConfig: params.channelConfig,
    guildInfo: params.guildInfo,
    memberRoleIds: params.memberRoleIds ?? [],
    sender: {
      id: params.userId,
      name: params.userName,
      tag: params.userTag,
    },
    allowNameMatching: params.allowNameMatching,
  });
  if (mode === "allowlist") {
    return hasAccessRestrictions && memberAllowed;
  }
  if (hasAccessRestrictions && !memberAllowed) {
    return false;
  }
  if (mode === "all") {
    return true;
  }
  if (mode === "own") {
    return Boolean(params.botId && params.messageAuthorId === params.botId);
  }
  return false;
}
