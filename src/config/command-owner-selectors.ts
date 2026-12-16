import { normalizeChatChannelId } from "../channels/ids.js";
import { normalizeAccountId, normalizeOptionalAccountId } from "../routing/account-id.js";
import type { OpenClawConfig } from "./types.openclaw.js";

function canonicalChannelId(value: string): string {
  return normalizeChatChannelId(value) ?? value.trim().toLowerCase();
}

/** The explicit account envelope; sender syntax remains owned by its channel. */
export function parseAccountQualifiedCommandOwner(entry: string):
  | {
      channelId: string;
      accountId: string;
      senderId: string;
    }
  | undefined {
  const match = /^account:([^:]+):([^:]+):(.+)$/i.exec(entry.trim());
  const channelId = match?.[1];
  const accountId = match && normalizeOptionalAccountId(match[2]);
  const senderId = match?.[3]?.trim();
  if (!channelId || !accountId || !senderId || senderId === "*") {
    return undefined;
  }
  return { channelId: canonicalChannelId(channelId), accountId, senderId };
}

/** Project a config selector into the existing channel-wide grammar, or exclude it. */
export function resolveCommandOwnerEntryForAccount(
  entry: string | number,
  scope: { channelId?: string | null; accountId?: string | null },
): string | undefined {
  const value = String(entry).trim();
  if (!/^account:/i.test(value)) {
    return value || undefined;
  }
  const selector = parseAccountQualifiedCommandOwner(value);
  return selector &&
    scope.channelId &&
    selector.channelId === canonicalChannelId(scope.channelId) &&
    selector.accountId === normalizeAccountId(scope.accountId)
    ? `${selector.channelId}:${selector.senderId}`
    : undefined;
}

/** Config facts for native approvals and delivery; this does not admit a turn. */
export function resolveCommandOwnerEntries(params: {
  cfg: OpenClawConfig;
  channelId: string;
  accountId?: string | null;
}): string[] {
  return (params.cfg.commands?.ownerAllowFrom ?? []).flatMap((entry) => {
    const value = resolveCommandOwnerEntryForAccount(entry, params);
    return value === undefined ? [] : [value];
  });
}

/** Doctor guidance for channels whose sender IDs are local to a server or tenant. */
export function collectAccountCommandOwnerWarnings(params: {
  cfg: OpenClawConfig;
  channelId: string;
  accountIds: readonly string[];
}): string[] {
  const accountIds = [...new Set(params.accountIds.map(normalizeAccountId))];
  if (accountIds.length < 2) {
    return [];
  }
  const channelId = canonicalChannelId(params.channelId);
  return (params.cfg.commands?.ownerAllowFrom ?? []).flatMap((entry, index) => {
    const value = String(entry).trim();
    if (!value || /^account:/i.test(value)) {
      return [];
    }
    const colon = value.indexOf(":");
    const prefix = colon > 0 ? normalizeChatChannelId(value.slice(0, colon)) : null;
    if (prefix && prefix !== channelId) {
      return [];
    }
    const senderId = prefix ? value.slice(colon + 1) : value;
    if (!senderId || senderId === "*") {
      return [];
    }
    return [
      `commands.ownerAllowFrom[${index}]=${JSON.stringify(value)} grants owner authority across all ${channelId} accounts (${accountIds.join(", ")}). Sender IDs on this channel can be server-local. To scope this grant, replace it with account:${channelId}:<accountId>:${senderId} for the intended account. Doctor left the global grant unchanged.`,
    ];
  });
}
