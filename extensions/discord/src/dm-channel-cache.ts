import { createHash } from "node:crypto";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";

export type DiscordDmChannelCacheScope = {
  accountId: string;
  token: string;
};

const MAX_ENTRIES = 1024;
const recipientByChannel = new Map<string, string | null>();
const channelByRecipient = new Map<string, string>();

function scopeKey(scope: DiscordDmChannelCacheScope): string {
  const credential = createHash("sha256").update(scope.token).digest("hex").slice(0, 16);
  return `${scope.accountId}:${credential}`;
}

export function rememberDiscordDmChannel(
  scope: DiscordDmChannelCacheScope,
  channelId: string,
  recipientId: string | null,
): void {
  const prefix = scopeKey(scope);
  recipientByChannel.set(`${prefix}:${channelId}`, recipientId);
  pruneMapToMaxSize(recipientByChannel, MAX_ENTRIES);
  if (recipientId) {
    channelByRecipient.set(`${prefix}:${recipientId}`, channelId);
    pruneMapToMaxSize(channelByRecipient, MAX_ENTRIES);
  }
}

export function lookupDiscordDmRecipient(
  scope: DiscordDmChannelCacheScope,
  channelId: string,
): string | null | undefined {
  return recipientByChannel.get(`${scopeKey(scope)}:${channelId}`);
}

export function lookupDiscordDmChannelId(
  scope: DiscordDmChannelCacheScope,
  recipientId: string,
): string | undefined {
  return channelByRecipient.get(`${scopeKey(scope)}:${recipientId}`);
}

export function clearDiscordDmChannelCacheForTest(): void {
  recipientByChannel.clear();
  channelByRecipient.clear();
}
