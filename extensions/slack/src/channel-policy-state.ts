import { normalizeAccountId } from "openclaw/plugin-sdk/account-resolution";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";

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

export function parseSlackChannelMention(raw: string): { id?: string; name?: string } {
  const trimmed = raw.trim();
  const mention = trimmed.match(/^<#([A-Z0-9]+)(?:\|([^>]+))?>$/i);
  if (mention) {
    const id = mention[1]?.toUpperCase();
    const name = mention[2]?.trim();
    return { id, name };
  }
  const prefixed = trimmed.replace(/^(slack:|channel:)/i, "");
  if (/^[CG][A-Z0-9]{8,}$/i.test(prefixed)) {
    return { id: prefixed.toUpperCase() };
  }
  const name = normalizeLowercaseStringOrEmpty(prefixed.replace(/^#/, ""));
  return name ? { name } : {};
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

export function resolveSlackNamedChannelEntries<T extends object>(params: {
  accountId: string;
  channels: Record<string, T> | undefined;
  channelId?: string | null;
  channelName?: string | null;
}): Record<string, T> | undefined {
  const bindings = new Map(slackChannelPolicyBindings.get(normalizeAccountId(params.accountId)));
  const savedName = normalizeLowercaseStringOrEmpty(params.channelName?.replace(/^#/, ""));
  for (const key of params.channelId ? Object.keys(params.channels ?? {}) : []) {
    const { id, name } = parseSlackChannelMention(key);
    const matches = id ? id === params.channelId : name !== undefined && name === savedName;
    if (matches && !bindings.has(key) && !/^team:/i.test(key)) {
      bindings.set(key, params.channelId!);
    }
  }
  return mergeSlackBoundChannelEntries(params.channels, bindings);
}
