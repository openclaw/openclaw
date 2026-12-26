import type { AuthorityState } from "../../../packages/openclaw-id-protocol/src/index.js";
import type { ScheduledWorkImpact } from "../../cron/service/openclaw-id-impact.js";
import type { AuthorityRefusal } from "./authority-result.js";
import type { StoredClaw } from "./claw-store.js";
import {
  scheduleLineageOfBinding,
  type ClientRecoveryTrustSource,
} from "./client-recovery-operations.js";
import { matchesRecoveryRegistration } from "./client-recovery.js";
import type { ClientTrust, ResetScheduler } from "./client-trust.js";
import { listOwnerAttention } from "./owner-attention.js";

export function remoteAccessCounts(state: AuthorityState) {
  const members = Object.values(state.members);
  return {
    members: members.length,
    ownerDevices: Object.keys(state.owner_devices).length,
    memberDevices: members.reduce((count, member) => count + member.peer_keys.length, 0),
    nodes: Object.keys(state.nodes).length,
  };
}

function recoveryCounts(trust: ClientTrust, source: ClientRecoveryTrustSource, nowMs: number) {
  const counts = {
    ownerKits: 0,
    memberKits: 0,
    ownerDevices: 0,
    memberDevices: 0,
    pendingRequests: 0,
  };
  for (const { registration, devices, pending } of trust.subjects) {
    const grant = source.liveGrant(trust.binding, registration.accountId);
    if (
      !registration.recoveryKey ||
      !grant ||
      !matchesRecoveryRegistration(trust.binding, registration, grant)
    ) {
      continue;
    }
    const { role, scopeDigest } = grant;
    counts[role === "owner" ? "ownerKits" : "memberKits"]++;
    counts[role === "owner" ? "ownerDevices" : "memberDevices"] += devices.filter(
      (device) => device.scopeDigest === scopeDigest,
    ).length;
    if (
      pending &&
      pending.expiresAtMs > nowMs &&
      pending.scopeDigest === scopeDigest &&
      pending.predecessorRevision === trust.revision &&
      pending.predecessorDigest === trust.digest
    ) {
      counts.pendingRequests++;
    }
  }
  return counts;
}

export function clientResetImpact(
  trust: ClientTrust,
  source: ClientRecoveryTrustSource | undefined,
  scheduler: ResetScheduler | undefined,
) {
  if (trust.pendingReset) {
    return {
      ok: false,
      code: "reset_pending",
      detail: "Finish the pending OpenClaw ID reset before previewing another",
    } satisfies AuthorityRefusal;
  }
  const nowMs = Date.now();
  const inventory = source?.resetInventory?.(trust.binding, nowMs);
  const lineage = scheduleLineageOfBinding(trust.binding);
  return {
    claw_id: trust.binding.clawId,
    hostname: inventory?.hostname ?? null,
    members: inventory?.members ?? null,
    ownerDevices: inventory?.ownerDevices ?? null,
    memberDevices: inventory?.memberDevices ?? null,
    nodes: inventory?.nodes ?? null,
    openInvites: inventory?.openInvites ?? null,
    pendingApprovals: inventory?.pendingApprovals ?? null,
    recovery: source ? recoveryCounts(trust, source, nowMs) : null,
    scheduledWork: scheduler?.openClawIdResetImpact?.(lineage) ?? null,
  };
}

export function resetImpact(
  record: StoredClaw | undefined,
  now: number,
  scheduledWorkImpact?: ScheduledWorkImpact,
) {
  if (!record?.authority || !record.binding || !record.hostname) {
    return {
      ok: false,
      code: "not_linked",
      detail: "this claw is not linked",
    } satisfies AuthorityRefusal;
  }
  const state = record.authority;
  const invites = [...Object.values(state.invites), ...Object.values(state.node_invites)];
  return {
    claw_id: record.claw_id,
    hostname: record.hostname,
    ...remoteAccessCounts(state),
    openInvites: invites.filter((invite) => invite.status === "open" && invite.cap.expires_at > now)
      .length,
    pendingApprovals: listOwnerAttention(record, now).filter(
      ({ kind }) => kind === "member-join" || kind === "node-join" || kind === "browser-request",
    ).length,
    scheduledWork:
      scheduledWorkImpact?.({ clawId: state.claw_id, rootPub: state.anchor.root_pub }) ?? null,
  };
}
