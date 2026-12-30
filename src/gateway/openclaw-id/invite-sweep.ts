import {
  parseStatement,
  withoutSpentInvites,
  type AuthorityEvent,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { StoredClaw, InviteReport } from "./claw-store.js";
import { expirePendingRedemptions } from "./invite-expiry.js";

export function withSweptInvites(
  record: StoredClaw & { authority: NonNullable<StoredClaw["authority"]> },
  now: number,
): {
  record: StoredClaw & { authority: NonNullable<StoredClaw["authority"]> };
  events: AuthorityEvent[];
} {
  const swept = expirePendingRedemptions(record.authority, now);
  const spent = withoutSpentInvites(swept.state, now);
  if (swept.expired.length === 0 && spent.removed.length === 0) {
    return { record, events: [] };
  }
  let reports = record.invite_reports;
  for (const inviteId of swept.expired) {
    reports = resolveReport(reports, inviteId, "expired", now);
  }
  return {
    record: {
      ...record,
      authority: spent.state,
      invite_reports: withoutReports(reports, spent.removed),
    },
    events: swept.expired.map((ref) => ({
      type: "notify_owners" as const,
      event: "redemption_resolved" as const,
      ref,
    })),
  };
}

function withoutReports(
  reports: StoredClaw["invite_reports"],
  inviteIds: readonly string[],
): StoredClaw["invite_reports"] {
  if (!reports || inviteIds.length === 0) {
    return reports;
  }
  const gone = new Set(inviteIds);
  return Object.fromEntries(Object.entries(reports).filter(([inviteId]) => !gone.has(inviteId)));
}

export function resolveReport(
  reports: StoredClaw["invite_reports"],
  inviteId: string,
  resolution: NonNullable<InviteReport["resolution"]>,
  now: number,
): StoredClaw["invite_reports"] {
  const report = reports?.[inviteId] ?? { email: null, display_name: null, location_hint: null };
  return { ...reports, [inviteId]: { ...report, resolution, resolved_at: now } };
}

export function resolvedInvite(
  input: unknown,
): { inviteId: string; resolution: "approved" | "denied" } | undefined {
  const parsed = parseStatement(input, "MembershipChange");
  if (!parsed.ok) {
    return undefined;
  }
  const target = parsed.statement.body.target;
  if ((target.op === "add" || target.op === "add_node") && target.invite_id) {
    return { inviteId: target.invite_id, resolution: "approved" };
  }
  return target.op === "deny_invite"
    ? { inviteId: target.invite_id, resolution: "denied" }
    : undefined;
}
