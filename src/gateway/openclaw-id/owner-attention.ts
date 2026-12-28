import type { StoredClaw } from "./claw-store.js";
import { isEnrollmentApprover } from "./client-recovery.js";
import { recoveryUsesOf } from "./device-kind.js";
import { isPendingExpired } from "./invite-expiry.js";
import type { MemberRecoveryUse } from "./member-recovery-use-contract.js";
import type { PublishOutcome } from "./publisher.js";
import type { OpenClawIdStatus } from "./service-status.js";
import type { BoundKeyRefusal } from "./tunnel-child/keyfile.js";

type MemberDisplay = { displayName: string | null; email: string | null };

export type OwnerAttention =
  | { kind: "kit-used"; id: string }
  | {
      kind: "browser-request";
      id: string;
      accountId: string;
      browser: string;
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

function pendingRequests(record: StoredClaw, now: number): OwnerAttention[] {
  const state = record.authority;
  const items: OwnerAttention[] = [];
  if (record.client_trust) {
    for (const i of record.client_trust.invites ?? []) {
      if (!i.pending || i.expiresAtMs <= now * 1000) {
        continue;
      }
      const id = `${i.kind}:${i.inviteId}:${Math.floor(i.pending.requestedAtMs / 1000)}`;
      items.push(
        i.kind === "member"
          ? { kind: "member-join", id, name: i.label, email: i.pending.email }
          : { kind: "node-join", id, name: i.label },
      );
    }
    for (const s of record.client_trust.subjects) {
      if (
        s.member &&
        s.pending &&
        isEnrollmentApprover(s.pending) &&
        s.pending.expiresAtMs > now * 1000
      ) {
        items.push({
          kind: "browser-request",
          id: `browser:${s.registration.accountId}:${s.pending.operationId}`,
          accountId: s.registration.accountId,
          browser: "Device",
        });
      }
    }
  }
  if (state) {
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
  }
  return items;
}

function recoveryId(clawId: string, use: MemberRecoveryUse) {
  return `recovery:${clawId}:${use.seq}:${use.peerKey}`;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

export function ownerAttentionBaseline(record: StoredClaw) {
  if (record.upgrade) {
    return record.upgrade.attention;
  }
  const pending = pendingRequests(record, nowSeconds()).map((item) => item.id);
  const recoveryThrough = record.member_recovery_uses?.at(-1)?.seq ?? 0;
  return pending.length || recoveryThrough ? { pending, recoveryThrough } : undefined;
}

export function listOwnerAttention(record: StoredClaw | undefined, now: number): OwnerAttention[] {
  if (!record) {
    return [];
  }
  const items = pendingRequests(record, now);
  for (const use of recoveryUsesOf(record)) {
    items.push({
      kind: "recovery-use",
      id: recoveryId(record.claw_id, use),
      accountId: use.accountId,
      peerKey: use.peerKey,
      memberName: use.memberName,
      deviceLabel: use.deviceLabel,
    });
  }
  return items;
}

type OwnerAttentionAlert = (item: OwnerAttention, isCurrent: () => boolean) => void;

export function deferOwnerAttention(record?: StoredClaw) {
  return Boolean(record?.authority && record.upgrade && record.upgrade.state !== "failed");
}

export function createOwnerAttentionAlerts(params: {
  onAttention: OwnerAttentionAlert | undefined;
  enabled: () => boolean;
  record: () => StoredClaw | undefined;
  memberProfiles: (accountIds: readonly string[]) => Promise<Record<string, MemberDisplay>>;
  warn: (message: string) => void;
}) {
  const raised = new Set<string>();
  let clawId: string | undefined;
  let deferredRefusal: BoundKeyRefusal | undefined;
  let deferredSuperseded = false;
  const current = (record = params.record()) => {
    if (record && record.claw_id !== clawId) {
      clawId = record.claw_id;
      raised.clear();
      deferredRefusal = undefined;
      deferredSuperseded = false;
    }
    return record;
  };
  let baselined = false;
  const raise = (item: OwnerAttention) => {
    const notify = params.onAttention;
    if (raised.has(item.id)) {
      return;
    }
    raised.add(item.id);
    const identity = clawId;
    const isCurrent = () => {
      const record = params.record();
      return (
        params.enabled() &&
        record?.claw_id === identity &&
        !deferOwnerAttention(record) &&
        (item.kind === "keys"
          ? Boolean(record?.authority)
          : listOwnerAttention(record, nowSeconds()).some((row) => row.id === item.id))
      );
    };
    if (!notify || item.kind !== "browser-request") {
      notify?.(item, isCurrent);
      return;
    }
    void params.memberProfiles([item.accountId]).then(
      (profiles) => {
        if (!isCurrent()) {
          if (identity === clawId) {
            raised.delete(item.id);
          }
          return;
        }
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
    const record = current();
    if (record?.authority && deferOwnerAttention(record)) {
      if (reason === "binding_superseded") {
        deferredSuperseded = true;
      } else {
        deferredRefusal = reason;
      }
    } else if (record?.authority) {
      raise({ kind: "keys", id: `keys:${record.claw_id}:${reason}`, reason });
    }
  };
  return {
    baseline(stored?: StoredClaw): void {
      const record = current(stored);
      if (baselined) {
        return;
      }
      baselined = true;
      if (!record) {
        return;
      }
      const baseline = ownerAttentionBaseline(record);
      if (baseline) {
        baseline.pending.forEach((id) => raised.add(id));
        for (const use of record.member_recovery_uses ?? []) {
          if (use.seq <= baseline.recoveryThrough) {
            raised.add(recoveryId(record.claw_id, use));
          }
        }
      }
    },
    observe(): void {
      const record = current();
      if (!record || deferOwnerAttention(record)) {
        return;
      }
      if (baselined) {
        listOwnerAttention(record, nowSeconds()).forEach(raise);
      }
      if (deferredRefusal) {
        raiseKeys(deferredRefusal);
        deferredRefusal = undefined;
      }
      if (deferredSuperseded) {
        raiseKeys("binding_superseded");
        deferredSuperseded = false;
      }
    },
    observeStatus(status: OpenClawIdStatus): void {
      deferredRefusal = undefined;
      if (status.state === "keys_refused") {
        raiseKeys(status.reason);
      }
    },
    observePublication(outcome: PublishOutcome): void {
      deferredSuperseded = false;
      if (outcome.state === "failed" && outcome.code === "binding_superseded") {
        raiseKeys("binding_superseded");
      }
    },
  };
}
