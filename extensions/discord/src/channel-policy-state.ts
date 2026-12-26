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

// A thread's later turns name its parent only by ID, so name keys need the parent's name. Unlike the
// channel info cache, this never evicts or expires: the guild's channels bound it, and a background
// completion can need a name long after the message that reported it.
const channelNames = resolveGlobalMap<string, string>(
  Symbol.for("openclaw.discord.channel-names"),
  "close-only",
);

export function recordDiscordChannelName(channelId?: string, name?: string): void {
  if (channelId && name) {
    channelNames.set(channelId, name);
  }
}

export function getDiscordChannelName(channelId: string): string | undefined {
  return channelNames.get(channelId);
}
