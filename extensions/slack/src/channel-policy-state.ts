import { normalizeAccountId } from "openclaw/plugin-sdk/account-resolution";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";

const slackChannelPolicyBindings = resolveGlobalMap<string, Map<string, string>>(
  Symbol.for("openclaw.slack.channel-policy-bindings"),
  "close-and-restart",
);

export function setSlackChannelPolicyBindings(
  accountId: string,
  bindings: ReadonlyMap<string, string>,
): void {
  // Each policy resolution replaces the account snapshot, including failed or empty lookups.
  slackChannelPolicyBindings.set(
    normalizeAccountId(accountId),
    new Map([...bindings].map(([key, id]) => [key, id.toUpperCase()])),
  );
}

export function getSlackChannelPolicyKeys(accountId: string, channelId?: string | null): string[] {
  const id = channelId?.trim().toUpperCase();
  if (!id) {
    return [];
  }
  const bindings = slackChannelPolicyBindings.get(normalizeAccountId(accountId));
  return [...(bindings ?? [])].filter(([, resolvedId]) => resolvedId === id).map(([key]) => key);
}

/**
 * Effective channel entries: each resolved name key is merged under its channel ID.
 * The channel-ID entry wins field by field, then bound keys in config order.
 */
export function mergeSlackBoundChannelEntries<T extends object>(
  channels: Record<string, T> | undefined,
  bindings: ReadonlyMap<string, string> | undefined,
): Record<string, T> | undefined {
  if (!channels) {
    return channels;
  }
  let merged = channels;
  for (const [key, id] of bindings ?? []) {
    // A binding whose key left the config must not create an empty, allowing entry.
    if (!Object.hasOwn(channels, key)) {
      continue;
    }
    merged = merged === channels ? { ...channels } : merged;
    const channelId = id.toUpperCase();
    merged[channelId] = Object.assign({}, channels[key], merged[channelId]);
  }
  return merged;
}

/** Channel entries as the account's monitor resolved them; inbound and actions share this view. */
export function resolveSlackBoundChannelEntries<T extends object>(
  accountId: string,
  channels: Record<string, T> | undefined,
): Record<string, T> | undefined {
  return mergeSlackBoundChannelEntries(
    channels,
    slackChannelPolicyBindings.get(normalizeAccountId(accountId)),
  );
}
