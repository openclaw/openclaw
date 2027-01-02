import type { ChannelGroupContext } from "openclaw/plugin-sdk/channel-contract";
import {
  intersectToolPolicies,
  resolveScopeRequireMention,
  resolveScopeToolsPolicy,
  type GroupToolPolicyConfig,
  type ScopeTree,
} from "openclaw/plugin-sdk/channel-policy";
import type { DiscordConfig } from "openclaw/plugin-sdk/config-contracts";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeAtHashSlug as normalizeDiscordSlug } from "openclaw/plugin-sdk/string-normalization-runtime";
import {
  mergeDiscordAccountConfig,
  resolveDefaultDiscordAccountId,
  resolveDiscordAccountConfig,
} from "./accounts.js";
import {
  findDiscordChannelPolicyKey,
  findDiscordGuildPolicyKey,
  getDiscordChannelPolicyBinding,
  listDiscordChannelNameRules,
  listDiscordChannelNameKeys,
  listDiscordGuildChannelSources,
  normalizeDiscordDisplaySlug,
  resolveDiscordGuildChannels,
} from "./channel-policy-state.js";
import {
  normalizeDiscordSlug as normalizeDiscordChannelSlug,
  resolveDiscordChannelConfigWithFallback,
} from "./monitor/allow-list.js";

const log = createSubsystemLogger("discord/channel-rules");
const reportedKeys = new Set<string>();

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

export function resolveDiscordPolicyScope(params: ChannelGroupContext): {
  tree: ScopeTree;
  path: string[];
  needsName?: boolean;
  stricterEntries?: Array<ScopeTree["scopes"][string]>;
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
  const idKey = findIdKey(params.groupId) ?? findIdKey(params.groupParentId);
  const nameKeys =
    idKey === undefined
      ? [...new Set(listDiscordChannelNameKeys(params.groupChannel))].filter((key) =>
          Object.hasOwn(channels ?? {}, key),
        )
      : [];
  const nameKey = nameKeys[0];
  const onlyNarrows =
    nameKey !== undefined &&
    (getDiscordChannelPolicyBinding(params.accountId, guildKey, nameKey) !== undefined ||
      normalizeDiscordDisplaySlug(nameKey) !== normalizeDiscordDisplaySlug(params.groupChannel));
  if (onlyNarrows) {
    const reported = JSON.stringify([params.accountId, guildKey, nameKey]);
    if (!reportedKeys.has(reported)) {
      reportedKeys.add(reported);
      log.warn(
        `channel rule "${nameKey}" does not name exactly one channel; using the stricter tool rules`,
      );
    }
  }
  const channelKey = idKey ?? (onlyNarrows ? undefined : nameKey);
  const channel = channelKey !== undefined ? channels?.[channelKey] : undefined;
  return {
    tree: { scopes: { guild, ...(channel ? { channel } : {}) } },
    path: channel ? ["guild", "channel"] : ["guild"],
    needsName:
      idKey === undefined &&
      listDiscordChannelNameRules(channels).some((rule) => rule.tools ?? rule.toolsBySender),
    stricterEntries: nameKeys.flatMap((key) => (key === channelKey ? [] : (channels?.[key] ?? []))),
  };
}

export function resolveDiscordGroupSystemPrompt(
  params: ChannelGroupContext & { chatType: string; recorded: boolean },
): string | undefined {
  const { groupId, groupSpace } = params;
  if (params.chatType !== "channel" || !groupId || !groupSpace) {
    return undefined;
  }
  const accountId = params.accountId ?? resolveDefaultDiscordAccountId(params.cfg);
  const guilds = mergeDiscordAccountConfig(params.cfg, accountId).guilds ?? {};
  const fallbackKey = resolveDiscordGuildKey(guilds, groupSpace, accountId);
  const channels =
    resolveDiscordGuildChannels(accountId, guilds, groupSpace) ??
    (fallbackKey ? guilds[fallbackKey]?.channels : undefined);
  const parentId = params.groupParentId ?? undefined;
  const givenName = params.groupChannel?.replace(/^#/, "") || undefined;
  const reassigned =
    params.recorded &&
    listDiscordGuildChannelSources(accountId, groupSpace).some(
      ({ channelKey, channelId }) =>
        channelKey &&
        channelId &&
        channelId !== (parentId ?? groupId) &&
        normalizeDiscordChannelSlug(channelKey) === normalizeDiscordChannelSlug(givenName ?? ""),
    );
  const name = reassigned ? undefined : givenName;
  return resolveDiscordChannelConfigWithFallback({
    guildInfo: { channels },
    channelId: groupId,
    channelSlug: !parentId && name ? normalizeDiscordChannelSlug(name) : "",
    ...(parentId
      ? { parentId, parentName: name, scope: "thread" as const }
      : { channelName: name }),
  })?.systemPrompt;
}

export function resolveDiscordGroupRequireMention(params: ChannelGroupContext): boolean {
  return resolveScopeRequireMention(resolveDiscordPolicyScope(params));
}

export function resolveDiscordGroupToolPolicy(
  params: ChannelGroupContext,
): GroupToolPolicyConfig | undefined {
  const { stricterEntries = [], ...scope } = resolveDiscordPolicyScope(params);
  const resolveTools = (tree: ScopeTree, path: string[]) =>
    resolveScopeToolsPolicy({
      tree,
      path,
      senderPolicyMode: params.senderPolicyMode,
      senderId: params.senderId,
      senderName: params.senderName,
      senderUsername: params.senderUsername,
      senderE164: params.senderE164,
    });
  return stricterEntries.reduce(
    (policy, entry) => {
      const limit = resolveTools({ scopes: { entry } }, ["entry"]);
      return limit
        ? intersectToolPolicies(policy, { allow: limit.allow, deny: limit.deny })
        : policy;
    },
    resolveTools(scope.tree, scope.path),
  );
}
