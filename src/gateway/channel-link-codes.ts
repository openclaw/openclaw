import { randomInt } from "node:crypto";

/** Codes stay in Gateway memory; a restart invalidates them and the member requests another. */
const CODE_TTL_MS = 10 * 60_000;
const ISSUE_LIMIT = 5;
const ISSUE_WINDOW_MS = 15 * 60_000;
// No I, L, O, 0 or 1, so a code survives being read aloud or retyped.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** A message that is exactly `link XXXX-XXXX`; the hyphen and case are optional. */
export const CHANNEL_LINK_CODE_MESSAGE = /^\s*link\s+([a-z2-9]{4})-?([a-z2-9]{4})\s*$/i;

export type ChannelLinkCodeTarget = Readonly<{
  profileId: string;
  channelId: string;
  accountId: string;
}>;

type PendingCode = ChannelLinkCodeTarget & { expiresAt: number };

const pending = new Map<string, PendingCode>();
const issued = new Map<string, number[]>();

function sameTarget(a: ChannelLinkCodeTarget, b: ChannelLinkCodeTarget) {
  return a.profileId === b.profileId && a.channelId === b.channelId && a.accountId === b.accountId;
}

export function cancelChannelLinkCode(target: ChannelLinkCodeTarget): void {
  for (const [code, entry] of pending) {
    if (sameTarget(entry, target)) {
      pending.delete(code);
    }
  }
}

/** One live code per profile, channel and account; issuing replaces the previous one. */
export function issueChannelLinkCode(
  target: ChannelLinkCodeTarget,
  now = Date.now(),
): { code: string; expiresAt: number } {
  for (const [code, entry] of pending) {
    if (entry.expiresAt <= now) {
      pending.delete(code);
    }
  }
  const recent = (issued.get(target.profileId) ?? []).filter((at) => at > now - ISSUE_WINDOW_MS);
  if (recent.length >= ISSUE_LIMIT) {
    issued.set(target.profileId, recent);
    throw new Error("Too many link codes requested. Wait a few minutes and try again.");
  }
  issued.set(target.profileId, [...recent, now]);
  cancelChannelLinkCode(target);
  let code: string;
  do {
    code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
  } while (pending.has(code));
  const expiresAt = now + CODE_TTL_MS;
  pending.set(code, { ...target, expiresAt });
  return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt };
}

function readMessageCode(message: string): string | undefined {
  const match = CHANNEL_LINK_CODE_MESSAGE.exec(message);
  return match ? `${match[1]}${match[2]}`.toUpperCase() : undefined;
}

/** A code exposed outside a direct message is no longer private, regardless of ingress. */
export function discardExposedChannelLinkCode(message: string): void {
  const code = readMessageCode(message);
  if (code) {
    pending.delete(code);
  }
}

/** Compare and spend synchronously, before the caller starts linking the verified sender. */
export function takeChannelLinkCode(
  message: string,
  ingress: Pick<ChannelLinkCodeTarget, "channelId" | "accountId">,
  now = Date.now(),
): ChannelLinkCodeTarget | undefined {
  const code = readMessageCode(message);
  if (!code) {
    return undefined;
  }
  const entry = pending.get(code);
  if (!entry) {
    return undefined;
  }
  if (entry.expiresAt <= now) {
    pending.delete(code);
    return undefined;
  }
  if (entry.channelId !== ingress.channelId || entry.accountId !== ingress.accountId) {
    return undefined;
  }
  pending.delete(code);
  return { profileId: entry.profileId, channelId: entry.channelId, accountId: entry.accountId };
}
