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

/** Whether startup matched this key to a channel, by name or as the channel's own ID. */
export function isDiscordChannelPolicyKeyMatched(
  accountId: string | null | undefined,
  guildKey: string,
  channelKey: string,
): boolean {
  return (
    policyBindings
      .get(normalizeAccountId(accountId))
      ?.channels.some(
        (binding) => binding.guildKey === guildKey && binding.channelKey === channelKey,
      ) === true
  );
}

/** The channel a name key was matched to. A key that is a channel's own ID stays usable as a name. */
export function getDiscordChannelPolicyBinding(
  accountId: string | null | undefined,
  guildKey: string,
  channelKey: string,
): string | undefined {
  return policyBindings
    .get(normalizeAccountId(accountId))
    ?.channels.find(
      (binding) =>
        binding.guildKey === guildKey &&
        binding.channelKey === channelKey &&
        binding.channelId !== channelKey,
    )?.channelId;
}

export function findDiscordChannelPolicyKey(
  accountId: string | null | undefined,
  guildKey: string,
  channelId: string,
): string | undefined {
  return policyBindings
    .get(normalizeAccountId(accountId))
    ?.channels.find(
      (binding) =>
        binding.guildKey === guildKey &&
        binding.channelId === channelId &&
        binding.channelKey !== channelId,
    )?.channelKey;
}
