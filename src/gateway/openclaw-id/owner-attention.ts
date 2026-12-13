// The owner Inbox's OpenClaw ID rows as the Gateway sees them, raised once each as a
// notification when it first appears. Rows already present when this Gateway loaded its
// record are not raised again: an earlier run raised them, or they predate notifications.
import type { StoredClaw } from "./claw-store.js";
import { isPendingExpired } from "./invite-expiry.js";
import type { PublishOutcome } from "./publisher.js";
import type { OpenClawIdStatus } from "./service-status.js";
import type { BoundKeyRefusal } from "./tunnel-child/keyfile.js";

type MemberDisplay = { displayName: string | null; email: string | null };

/** One owner Inbox row; `id` is stable for the row's whole life. */
export type OwnerAttention =
  | {
      kind: "browser-request";
      id: string;
      accountId: string;
      browser: string;
      /** Filled from the member's current profile right before alerting. */
      name?: string | null;
      email?: string | null;
    }
  | { kind: "member-join"; id: string; name: string; email: string | null }
  | { kind: "node-join"; id: string; name: string }
  | {
      kind: "recovery-use";
      id: string;
      accountId: string;
      peerKey: string;
      memberName: string;
      deviceLabel: string;
    }
  | { kind: "keys"; id: string; reason: BoundKeyRefusal | "binding_superseded" };

/** The request and recovery rows of a linked claw's record as of `now` (unix seconds). */
function listOwnerAttention(record: StoredClaw | undefined, now: number): OwnerAttention[] {
  const state = record?.authority;
  if (!record || !state) {
    return [];
  }
  const items: OwnerAttention[] = [];
  for (const [accountId, entry] of Object.entries(record.member_browser_requests ?? {})) {
    const notice = entry.notice;
    if (notice && notice.expiresAt > now && Object.hasOwn(state.members, accountId)) {
      items.push({
        kind: "browser-request",
        id: `browser:${accountId}:${notice.requestId}`,
        accountId,
        browser: notice.label,
      });
    }
  }
  for (const [inviteId, invite] of Object.entries(state.invites)) {
    if (invite.status === "pending" && invite.pending && !isPendingExpired(invite, now)) {
      const report = record.invite_reports?.[inviteId];
      items.push({
        kind: "member-join",
        id: `member:${inviteId}:${invite.pending.requested_at}`,
        name: report?.display_name || report?.email || invite.cap.label,
        email: report?.email ?? null,
      });
    }
  }
  for (const [inviteId, invite] of Object.entries(state.node_invites ?? {})) {
    if (invite.status === "pending" && invite.pending && !isPendingExpired(invite, now)) {
      items.push({
        kind: "node-join",
        id: `node:${inviteId}:${invite.pending.requested_at}`,
        name: invite.cap.label,
      });
    }
  }
  for (const use of record.member_recovery_uses ?? []) {
    items.push({
      kind: "recovery-use",
      id: `recovery:${record.claw_id}:${use.seq}:${use.peerKey}`,
      accountId: use.accountId,
      peerKey: use.peerKey,
      memberName: use.memberName,
      deviceLabel: use.deviceLabel,
    });
  }
  return items;
}

type OwnerAttentionAlert = (item: OwnerAttention, isCurrent: () => boolean) => void;

/**
 * Raises each owner Inbox row once per Gateway lifetime. Request and recovery rows are
 * listed from the loaded record; key rows are raised as status and publication find them.
 * `isCurrent` turns false once OpenClaw ID is off or the row is no longer listed.
 */
export function createOwnerAttentionAlerts(params: {
  onAttention: OwnerAttentionAlert | undefined;
  enabled: () => boolean;
  record: () => StoredClaw | undefined;
  memberProfiles: (accountIds: readonly string[]) => Promise<Record<string, MemberDisplay>>;
  warn: (message: string) => void;
}) {
  const raised = new Set<string>();
  let baselined = false;
  const now = () => Math.floor(Date.now() / 1000);
  const isListed = (item: OwnerAttention) =>
    item.kind === "keys" ||
    listOwnerAttention(params.record(), now()).some((row) => row.id === item.id);
  const raise = (item: OwnerAttention) => {
    const notify = params.onAttention;
    if (raised.has(item.id)) {
      return;
    }
    raised.add(item.id);
    const isCurrent = () => params.enabled() && isListed(item);
    if (!notify || item.kind !== "browser-request") {
      notify?.(item, isCurrent);
      return;
    }
    // The member's current profile names the request; the mailbox sender's claim does not.
    void params.memberProfiles([item.accountId]).then(
      (profiles) => {
        const profile = profiles[item.accountId];
        notify(
          { ...item, name: profile?.displayName ?? null, email: profile?.email ?? null },
          isCurrent,
        );
      },
      (error: unknown) => params.warn(`openclaw-id: owner alert skipped: ${String(error)}`),
    );
  };
  const raiseKeys = (reason: BoundKeyRefusal | "binding_superseded") => {
    const record = params.record();
    if (record?.authority) {
      raise({ kind: "keys", id: `keys:${record.claw_id}:${reason}`, reason });
    }
  };
  return {
    /** Records the rows present when the record first loads, without raising them. */
    baseline(): void {
      if (!baselined) {
        baselined = true;
        listOwnerAttention(params.record(), now()).forEach((item) => raised.add(item.id));
      }
    },
    /** Raises rows that appeared since the last look. An unloaded record changes nothing. */
    observe(): void {
      if (baselined) {
        listOwnerAttention(params.record(), now()).forEach(raise);
      }
    },
    observeStatus(status: OpenClawIdStatus): void {
      if (status.state === "keys_refused") {
        raiseKeys(status.reason);
      }
    },
    observePublication(outcome: PublishOutcome): void {
      if (outcome.state === "failed" && outcome.code === "binding_superseded") {
        raiseKeys("binding_superseded");
      }
    },
  };
}
