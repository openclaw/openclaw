import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";

export type DiscordChannelPolicyBinding = {
  guildKey: string;
  channelKey: string;
  channelId: string;
};

const policyBindings = resolveGlobalMap<
  string,
  { channels: readonly DiscordChannelPolicyBinding[]; guilds: ReadonlyMap<string, string> }
>(Symbol.for("openclaw.discord.policy-bindings"), "close-and-restart");

export function setDiscordPolicyBindings(
  accountId: string,
  bindings: readonly DiscordChannelPolicyBinding[],
  guilds: ReadonlyMap<string, string> = new Map(),
): void {
  policyBindings.set(normalizeAccountId(accountId), { channels: bindings, guilds });
}

export function findDiscordGuildPolicyKey(
  accountId: string | null | undefined,
  guildId: string,
): string | undefined {
  return policyBindings.get(normalizeAccountId(accountId))?.guilds.get(guildId);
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

const channelNames = resolveGlobalMap<string, string>(
  Symbol.for("openclaw.discord.channel-names"),
  "close-only",
);

export function recordDiscordChannelName(channelId: string, name: string): void {
  channelNames.set(channelId, name);
}

export function seedDiscordChannelName(channelId: string, name?: string): void {
  if (name && !channelNames.has(channelId)) {
    channelNames.set(channelId, name);
  }
}

export function getDiscordChannelName(channelId?: string | null): string | undefined {
  return channelId ? channelNames.get(channelId) : undefined;
}
