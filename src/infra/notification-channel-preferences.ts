// Per-linked-account chat app notification settings. Account defaults (categories,
// quiet hours, agent filter) come from the Web Push user preferences; each linked
// channel account adds its own on/off switch, category and detail overrides.
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { UserChannelIdentity } from "../state/user-profiles.types.js";
import {
  normalizeWebPushDevicePreferences,
  resolveEffectiveWebPushPreferences,
} from "./push-web-preferences.js";

export const CHANNEL_NOTIFICATION_PREFERENCES_KEY = "notifications.channels.v1";

/** Stable key of one linked account inside the `accounts` record. */
export function channelNotificationAccountKey(identity: UserChannelIdentity): string {
  return JSON.stringify([identity.channelId, identity.accountId, identity.senderId]);
}

function readAccounts(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) && isRecord(value.accounts) ? value.accounts : undefined;
}

/** True when any linked account entry is switched on; a cheap gate before link reads. */
export function hasEnabledChannelNotificationAccount(value: unknown): boolean {
  const accounts = readAccounts(value);
  return Boolean(
    accounts && Object.values(accounts).some((entry) => isRecord(entry) && entry.enabled === true),
  );
}

/**
 * Effective settings for one linked account. Accounts are off until switched on,
 * and use the `private` detail level unless the account entry chooses another.
 */
export function resolveEffectiveChannelNotificationPreferences(params: {
  user?: unknown;
  channels?: unknown;
  identity: UserChannelIdentity;
}): ReturnType<typeof resolveEffectiveWebPushPreferences> {
  const accounts = readAccounts(params.channels);
  const key = channelNotificationAccountKey(params.identity);
  const entry = accounts && Object.hasOwn(accounts, key) ? accounts[key] : undefined;
  const effective = resolveEffectiveWebPushPreferences({ user: params.user, device: entry });
  return {
    ...effective,
    enabled: isRecord(entry) && entry.enabled === true,
    label: "",
    detailLevel: normalizeWebPushDevicePreferences(entry).detailLevel ?? "private",
  };
}
