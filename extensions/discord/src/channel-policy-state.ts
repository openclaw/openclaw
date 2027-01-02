import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { normalizeChannelSlug } from "openclaw/plugin-sdk/channel-targets";
import type { DiscordGuildEntry } from "openclaw/plugin-sdk/config-contracts";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";

export type DiscordChannelPolicyBinding = {
  guildKey: string;
  channelKey: string;
  channelId: string;
};

type DiscordGuildChannels = NonNullable<DiscordGuildEntry["channels"]>;
export type DiscordGuildChannelSource = {
  guildId: string;
  guildKey: string;
  channelKey?: string;
  channelId?: string;
};

const policyBindings = resolveGlobalMap<
  string,
  {
    channels: readonly DiscordChannelPolicyBinding[];
    guilds: ReadonlyMap<string, string>;
    sources: readonly DiscordGuildChannelSource[];
  }
>(Symbol.for("openclaw.discord.policy-bindings"), "close-and-restart");

export function setDiscordPolicyBindings(
  accountId: string,
  bindings: readonly DiscordChannelPolicyBinding[],
  guilds: ReadonlyMap<string, string> = new Map(),
  sources: readonly DiscordGuildChannelSource[] = [],
): void {
  policyBindings.set(normalizeAccountId(accountId), { channels: bindings, guilds, sources });
}

export function findDiscordGuildPolicyKey(
  accountId: string | null | undefined,
  guildId: string,
): string | undefined {
  return policyBindings.get(normalizeAccountId(accountId))?.guilds.get(guildId);
}

export function mergeDiscordGuildChannels(
  guilds: Record<string, DiscordGuildEntry>,
  existing: DiscordGuildChannels | undefined,
  { guildKey, channelKey, channelId }: DiscordGuildChannelSource,
): DiscordGuildChannels {
  const source = guilds[guildKey]?.channels;
  const merged = { ...source, ...existing };
  const named = channelKey && channelId ? source?.[channelKey] : undefined;
  return named && channelId
    ? { ...merged, [channelId]: { ...named, ...merged[channelId] } }
    : merged;
}

export function listDiscordGuildChannelSources(
  accountId: string,
  guildId: string,
): DiscordGuildChannelSource[] {
  const sources = policyBindings.get(normalizeAccountId(accountId))?.sources ?? [];
  return sources.filter((source) => source.guildId === guildId);
}

export function resolveDiscordGuildChannels(
  accountId: string,
  guilds: Record<string, DiscordGuildEntry>,
  guildId: string,
): DiscordGuildChannels | undefined {
  return listDiscordGuildChannelSources(accountId, guildId)
    .filter((source) => guilds[source.guildKey])
    .reduce<DiscordGuildChannels | undefined>(
      (channels, source) => mergeDiscordGuildChannels(guilds, channels, source),
      guilds[guildId]?.channels,
    );
}

export function getDiscordChannelPolicyBinding(
  accountId: string | null | undefined,
  guildKey: string,
  channelKey: string,
): string | undefined {
  return policyBindings
    .get(normalizeAccountId(accountId))
    ?.channels.find((binding) => binding.guildKey === guildKey && binding.channelKey === channelKey)
    ?.channelId;
}

export function findDiscordChannelPolicyKey(
  accountId: string | null | undefined,
  guildKey: string,
  channelId: string,
): string | undefined {
  return policyBindings
    .get(normalizeAccountId(accountId))
    ?.channels.find((binding) => binding.guildKey === guildKey && binding.channelId === channelId)
    ?.channelKey;
}

export function isDiscordChannelIdKey(key = ""): boolean {
  return /^#?\d{17,20}$/.test(key);
}

export function listDiscordChannelNameRules<T>(channels: Record<string, T> = {}): T[] {
  const keys = Object.keys(channels).filter((key) => key !== "*" && !isDiscordChannelIdKey(key));
  return keys.flatMap((key) => channels[key] ?? []);
}

export function normalizeDiscordDisplaySlug(value?: string | null) {
  return normalizeLowercaseStringOrEmpty(value)
    .normalize("NFC")
    .replace(/[\uFE0E\uFE0F\u20E3]/g, "")
    .replace(/^#/, "")
    .replace(/[\s_]+/g, "-")
    .replace(/[^\p{L}\p{M}\p{N}-]+/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function listDiscordChannelNameKeys(name?: string | null): string[] {
  return [
    normalizeDiscordDisplaySlug(name),
    name?.trim(),
    normalizeChannelSlug(name ?? ""),
  ].flatMap((key) => (key && key !== "*" && !isDiscordChannelIdKey(key) ? [key, `#${key}`] : []));
}
