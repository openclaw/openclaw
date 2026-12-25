import {
  PENDING_REDEMPTION_TTL_SECONDS,
  nextOwnerExpiry,
  type AuthorityState,
  type InviteRecord,
  type NodeInviteRecord,
  type UnixSeconds,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { StoredClaw } from "./claw-store.js";

export function isPendingExpired(
  invite: InviteRecord | NodeInviteRecord,
  now: UnixSeconds,
): boolean {
  return (
    invite.status === "pending" &&
    invite.pending !== null &&
    invite.pending.requested_at + PENDING_REDEMPTION_TTL_SECONDS <= now
  );
}

export function expirePendingRedemptions(
  state: AuthorityState,
  now: UnixSeconds,
): { state: AuthorityState; expired: string[] } {
  const expired = [...Object.entries(state.invites), ...Object.entries(state.node_invites)]
    .filter(([, invite]) => isPendingExpired(invite, now))
    .map(([inviteId]) => inviteId);
  if (expired.length === 0) {
    return { state, expired };
  }
  const invites = { ...state.invites };
  const node_invites = { ...state.node_invites };
  for (const inviteId of expired) {
    if (Object.hasOwn(invites, inviteId)) {
      invites[inviteId] = { ...invites[inviteId]!, status: "consumed", pending: null };
    } else {
      node_invites[inviteId] = { ...node_invites[inviteId]!, status: "consumed", pending: null };
    }
  }
  return { state: { ...state, invites, node_invites }, expired };
}

function nextInviteExpiry(
  state: AuthorityState | null | undefined,
  now: number,
): number | undefined {
  const deadlines = [
    ...Object.values(state?.invites ?? {}),
    ...Object.values(state?.node_invites ?? {}),
  ].flatMap((invite) => {
    const deadline =
      invite.status === "pending" && invite.pending
        ? invite.pending.requested_at + PENDING_REDEMPTION_TTL_SECONDS
        : invite.status === "open"
          ? invite.cap.expires_at
          : undefined;
    return deadline !== undefined && deadline > now ? [deadline] : [];
  });
  return deadlines.length > 0 ? Math.min(...deadlines) : undefined;
}

export function nextPeopleExpiry(record: StoredClaw | undefined, now: number): number | undefined {
  const state = record?.authority;
  const deadlines = [
    ...(record?.client_trust?.invites ?? [])
      .map((i) => Math.ceil(i.expiresAtMs / 1000))
      .filter((t) => t > now),
    ...(record?.client_trust?.subjects ?? [])
      .flatMap((s) => (s.pending ? [Math.ceil(s.pending.expiresAtMs / 1000)] : []))
      .filter((t) => t > now),
    nextInviteExpiry(state, now),
    state ? nextOwnerExpiry(state, now) : undefined,
    ...Object.entries(record?.member_browser_requests ?? {}).flatMap(([accountId, entry]) =>
      Object.hasOwn(state?.members ?? {}, accountId) && entry.notice && entry.notice.expiresAt > now
        ? [entry.notice.expiresAt]
        : [],
    ),
  ].filter((value): value is number => value !== undefined && value !== null);
  return deadlines.length > 0 ? Math.min(...deadlines) : undefined;
}
