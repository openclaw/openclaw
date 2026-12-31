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

export function mergeSlackBoundChannelEntries<T extends object>(
  channels: Record<string, T> | undefined,
  bindings: ReadonlyMap<string, string> | undefined,
): Record<string, T> | undefined {
  if (!channels) {
    return channels;
  }
  const ordered = [...(bindings ?? [])]
    .map(([key, id]) => {
      const channelId = id.toUpperCase();
      const idKey = key.replace(/^(slack:|channel:)/i, "").toUpperCase() === channelId;
      return { key, channelId, idKey };
    })
    .toSorted((a, b) => Number(b.idKey) - Number(a.idKey));
  let merged = channels;
  for (const { key, channelId } of ordered) {
    if (!Object.hasOwn(channels, key)) {
      continue;
    }
    merged = merged === channels ? { ...channels } : merged;
    merged[channelId] = Object.assign({}, channels[key], merged[channelId]);
  }
  return merged;
}

export function resolveSlackBoundChannelEntries<T extends object>(
  accountId: string,
  channels: Record<string, T> | undefined,
): Record<string, T> | undefined {
  return mergeSlackBoundChannelEntries(
    channels,
    slackChannelPolicyBindings.get(normalizeAccountId(accountId)),
  );
}
