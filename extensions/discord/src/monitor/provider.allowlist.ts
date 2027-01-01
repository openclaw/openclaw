import {
  addAllowlistUserEntriesFromConfigEntry,
  buildAllowlistResolutionSummary,
  canonicalizeAllowlistWithResolvedIds,
  patchAllowlistUsersInConfigEntries,
  summarizeMapping,
} from "openclaw/plugin-sdk/allow-from";
import { normalizeChannelSlug } from "openclaw/plugin-sdk/channel-targets";
import type { DiscordAccountConfig, DiscordGuildEntry } from "openclaw/plugin-sdk/config-contracts";
import { isDangerousNameMatchingEnabled } from "openclaw/plugin-sdk/dangerous-name-runtime";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  type DiscordChannelPolicyBinding,
  isDiscordChannelIdKey,
  normalizeDiscordDisplaySlug,
  setDiscordPolicyBindings,
} from "../channel-policy-state.js";
import { resolveDiscordChannelAllowlist } from "../resolve-channels.js";
import { resolveDiscordUserAllowlist, type DiscordUserResolution } from "../resolve-users.js";

type GuildEntries = Record<string, DiscordGuildEntry>;
type ChannelResolutionInput = { input: string; guildKey: string; channelKey?: string };
type DiscordChannelResolvedGroup = {
  target: string;
  aliases: string[];
  guildName?: string;
  channelName?: string;
  note?: string;
};

function formatResolutionLogDetails(base: string, details: Array<string | undefined>): string {
  const nonEmpty = details
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  return nonEmpty.length > 0 ? `${base} (${nonEmpty.join("; ")})` : base;
}

function hasGuildEntries(value: GuildEntries): boolean {
  return Object.keys(value).length > 0;
}

function collectChannelResolutionInputs(guildEntries: GuildEntries): ChannelResolutionInput[] {
  const entries: ChannelResolutionInput[] = [];
  for (const [guildKey, guildCfg] of Object.entries(guildEntries)) {
    if (guildKey === "*") {
      continue;
    }
    const numericGuild = /^\d+$/.test(guildKey);
    const channels = guildCfg?.channels ?? {};
    const rank = (key: string) =>
      isDiscordChannelIdKey(key)
        ? -1
        : Number(normalizeDiscordDisplaySlug(key) === normalizeChannelSlug(key));
    const channelKeys = Object.keys(channels)
      .filter((key) => key !== "*")
      .toSorted((a, b) => rank(a) - rank(b));
    if (channelKeys.length === 0) {
      if (!numericGuild) {
        entries.push({ input: guildKey, guildKey });
      }
      continue;
    }
    for (const channelKey of channelKeys) {
      if (numericGuild && /^\d+$/.test(channelKey)) {
        continue;
      }
      entries.push({
        input: `${guildKey}/${channelKey}`,
        guildKey,
        channelKey,
      });
    }
  }
  return entries;
}

async function resolveUserAllowlist<T>(
  params: { token: string; fetcher: typeof fetch; runtime: RuntimeEnv },
  existing: T,
  entries: string[],
  scope: "user" | "channel user",
  transform: (existing: T, resolvedMap: Map<string, DiscordUserResolution>) => T,
): Promise<T> {
  const { token, fetcher, runtime } = params;
  if (entries.length === 0) {
    return existing;
  }
  try {
    const resolvedUsers = await resolveDiscordUserAllowlist({
      token,
      entries,
      fetcher,
    });
    const { resolvedMap, mapping, unresolved } = buildAllowlistResolutionSummary(resolvedUsers, {
      formatResolved: (entry) => {
        const displayName = entry.name?.trim();
        const target = displayName || entry.id;
        const base = !target || entry.input === target ? entry.input : `${entry.input}→${target}`;
        const formatted = formatResolutionLogDetails(base, [
          displayName && entry.id && entry.id !== entry.input ? `id:${entry.id}` : undefined,
          entry.guildName ? `guild:${entry.guildName}` : undefined,
          entry.note,
        ]);
        return formatted === entry.input ? null : formatted;
      },
      formatUnresolved: (entry) =>
        formatResolutionLogDetails(entry.input, [
          entry.name ? `name:${entry.name}` : undefined,
          entry.guildName ? `guild:${entry.guildName}` : undefined,
          entry.note,
        ]),
    });
    const next = transform(existing, resolvedMap);
    summarizeMapping(`discord ${scope}s`, mapping, unresolved, runtime);
    return next;
  } catch (err) {
    runtime.log?.(
      `discord ${scope} resolve failed; using config entries. ${formatErrorMessage(err)}`,
    );
    return existing;
  }
}

function collectGuildUserEntries(guildEntries: GuildEntries): Set<string> {
  const userEntries = new Set<string>();
  for (const guild of Object.values(guildEntries)) {
    addAllowlistUserEntriesFromConfigEntry(userEntries, guild);
    for (const channel of Object.values(guild.channels ?? {})) {
      addAllowlistUserEntriesFromConfigEntry(userEntries, channel);
    }
  }
  return userEntries;
}

export async function resolveDiscordAllowlistConfig(params: {
  accountId: string;
  token: string;
  guildEntries: GuildEntries | undefined;
  allowFrom: unknown;
  discordConfig: DiscordAccountConfig;
  fetcher: typeof fetch;
  runtime: RuntimeEnv;
}): Promise<{ guildEntries: GuildEntries | undefined; allowFrom: string[] | undefined }> {
  let guildEntries = params.guildEntries ?? {};
  let allowFrom = Array.isArray(params.allowFrom)
    ? normalizeStringEntries(params.allowFrom)
    : undefined;
  const channelPolicyBindings: DiscordChannelPolicyBinding[] = [];
  const guildPolicyBindings = new Map<string, string>();

  if (hasGuildEntries(guildEntries)) {
    const sourceGuildEntries = guildEntries;
    const { token, fetcher, runtime } = params;
    guildEntries = await (async (): Promise<GuildEntries> => {
      const entries = collectChannelResolutionInputs(sourceGuildEntries);
      if (entries.length === 0) {
        return sourceGuildEntries;
      }
      try {
        const resolved = await resolveDiscordChannelAllowlist({
          token,
          entries: entries.map((entry) => entry.input),
          fetcher,
        });
        const sourceByInput = new Map(entries.map((entry) => [entry.input, entry]));
        const nextGuilds = { ...sourceGuildEntries };
        const mappingByTarget = new Map<string, DiscordChannelResolvedGroup>();
        const unresolved: string[] = [];
        for (const entry of resolved) {
          const source = sourceByInput.get(entry.input);
          if (!source) {
            continue;
          }
          // Shadow wildcard access for collisions only in this resolved policy.
          // Never mutate the authored rules or override an explicit numeric rule.
          for (const id of entry.ambiguousGuildIds ?? []) {
            nextGuilds[id] ??= { channels: { "*": { enabled: false } } };
          }
          const sourceGuild = sourceGuildEntries[source.guildKey] ?? {};
          // A missing child must not drop a uniquely identified guild's restrictions.
          if (entry.guildId && (entry.resolved || source.guildKey !== entry.guildId)) {
            if (!guildPolicyBindings.has(entry.guildId)) {
              guildPolicyBindings.set(entry.guildId, source.guildKey);
            }
            const existing = nextGuilds[entry.guildId] ?? {};
            let mergedChannels = {
              ...sourceGuild.channels,
              ...existing.channels,
            };
            if (entry.resolved && source.channelKey && entry.channelId) {
              const sourceChannel = sourceGuild.channels?.[source.channelKey];
              const name = normalizeDiscordDisplaySlug(source.channelKey);
              const linkedByFullName = channelPolicyBindings.some(
                ({ guildKey, channelId, channelKey }) =>
                  guildKey === source.guildKey &&
                  channelId === entry.channelId &&
                  !isDiscordChannelIdKey(channelKey) &&
                  normalizeDiscordDisplaySlug(channelKey) !== name,
              );
              if (sourceChannel && !linkedByFullName) {
                mergedChannels = {
                  ...mergedChannels,
                  [entry.channelId]: { ...sourceChannel, ...mergedChannels[entry.channelId] },
                };
              }
            }
            nextGuilds[entry.guildId] = {
              ...sourceGuild,
              ...existing,
              channels: mergedChannels,
            };
          }
          if (!entry.resolved || !entry.guildId) {
            unresolved.push(
              formatResolutionLogDetails(entry.input, [
                entry.guildName
                  ? `guild:${entry.guildName}`
                  : entry.guildId
                    ? `guildId:${entry.guildId}`
                    : undefined,
                entry.channelName
                  ? `channel:${entry.channelName}`
                  : entry.channelId
                    ? `channelId:${entry.channelId}`
                    : undefined,
                entry.note,
              ]),
            );
            continue;
          }
          if (source.channelKey && entry.channelId && source.channelKey !== entry.channelId) {
            channelPolicyBindings.push({
              guildKey: source.guildKey,
              channelKey: source.channelKey,
              channelId: entry.channelId,
            });
          }
          const target = entry.channelId ? `${entry.guildId}/${entry.channelId}` : entry.guildId;
          const existingGroup =
            mappingByTarget.get(target) ??
            ({
              target,
              aliases: [],
              guildName: entry.guildName,
              channelName: entry.channelName,
              note: entry.note,
            } satisfies DiscordChannelResolvedGroup);
          if (entry.input !== target && !existingGroup.aliases.includes(entry.input)) {
            existingGroup.aliases.push(entry.input);
          }
          for (const key of ["guildName", "channelName", "note"] as const) {
            if (!existingGroup[key] && entry[key]) {
              existingGroup[key] = entry[key];
            }
          }
          mappingByTarget.set(target, existingGroup);
        }
        const mapping = [...mappingByTarget.values()].map((group) => {
          const aliases = group.aliases;
          const preview = aliases.slice(0, 3).join(", ");
          const aliasSummary =
            aliases.length === 0
              ? undefined
              : aliases.length <= 3
                ? preview
                : `${preview}, +${aliases.length - 3} more`;
          return formatResolutionLogDetails(group.target, [
            group.guildName ? `guild:${group.guildName}` : undefined,
            group.channelName ? `channel:${group.channelName}` : undefined,
            group.note,
            aliasSummary ? `aliases:${aliasSummary}` : undefined,
          ]);
        });
        summarizeMapping("discord channels", mapping, unresolved, runtime);
        return nextGuilds;
      } catch (err) {
        runtime.log?.(
          `discord channel resolve failed; using config entries. ${formatErrorMessage(err)}`,
        );
        return sourceGuildEntries;
      }
    })();
  }
  setDiscordPolicyBindings(params.accountId, channelPolicyBindings, guildPolicyBindings);

  if (isDangerousNameMatchingEnabled(params.discordConfig)) {
    allowFrom = await resolveUserAllowlist(
      params,
      allowFrom,
      (allowFrom ?? []).filter((entry) => entry !== "*"),
      "user",
      (existing, resolvedMap) => canonicalizeAllowlistWithResolvedIds({ existing, resolvedMap }),
    );

    if (hasGuildEntries(guildEntries)) {
      guildEntries = await resolveUserAllowlist(
        params,
        guildEntries,
        [...collectGuildUserEntries(guildEntries)],
        "channel user",
        (existing, resolvedMap) => {
          const nextGuilds = patchAllowlistUsersInConfigEntries({
            entries: existing,
            resolvedMap,
            strategy: "canonicalize",
          });
          for (const [guildKey, guildConfig] of Object.entries(nextGuilds)) {
            const nextGuild = { ...guildConfig };
            const channels = guildConfig.channels ?? {};
            nextGuild.channels = patchAllowlistUsersInConfigEntries({
              entries: channels,
              resolvedMap,
              strategy: "canonicalize",
            });
            nextGuilds[guildKey] = nextGuild;
          }
          return nextGuilds;
        },
      );
    }
  }

  return {
    guildEntries: hasGuildEntries(guildEntries) ? guildEntries : undefined,
    allowFrom,
  };
}
