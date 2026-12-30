import { MAX_INVITE_LIFETIME_SECONDS } from "../invites.js";
import type { UnixSeconds } from "../statements/types.js";
import {
  CERT_CLOCK_SKEW_SECONDS,
  type AuthorityState,
  type InviteRecord,
  type NodeInviteRecord,
} from "./state.js";

export function isInviteSpent(invite: InviteRecord | NodeInviteRecord, now: UnixSeconds): boolean {
  return invite.status !== "pending" && invite.cap.expires_at + CERT_CLOCK_SKEW_SECONDS <= now;
}

export function withoutSpentInvites(
  state: AuthorityState,
  now: UnixSeconds,
): { state: AuthorityState; removed: string[] } {
  const removed = [...Object.entries(state.invites), ...Object.entries(state.node_invites)]
    .filter(([, invite]) => isInviteSpent(invite, now))
    .map(([inviteId]) => inviteId);
  if (removed.length === 0) {
    return { state, removed };
  }
  const gone = new Set(removed);
  const invites = Object.fromEntries(
    Object.entries(state.invites).filter(([inviteId]) => !gone.has(inviteId)),
  );
  const node_invites = Object.fromEntries(
    Object.entries(state.node_invites).filter(([id]) => !gone.has(id)),
  );
  return { state: { ...state, invites, node_invites }, removed };
}

export function inviteLifetimeError(
  expiresAt: UnixSeconds,
  now: UnixSeconds,
): { code: "expired" | "limit_reached"; detail: string } | null {
  if (expiresAt <= now) {
    return { code: "expired", detail: "invite expired" };
  }
  if (expiresAt > now + MAX_INVITE_LIFETIME_SECONDS + CERT_CLOCK_SKEW_SECONDS) {
    const days = MAX_INVITE_LIFETIME_SECONDS / 86400;
    return { code: "limit_reached", detail: `an invite lasts at most ${days} days` };
  }
  return null;
}
