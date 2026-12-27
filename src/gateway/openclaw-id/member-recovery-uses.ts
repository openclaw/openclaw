import { fingerprint } from "../../../packages/openclaw-id-protocol/src/index.js";
import type { StoredClaw } from "./claw-store.js";
import type { PreparedMemberRole } from "./member-profile-role-contract.js";
import { retainMemberProfiles, type OpenClawIdMemberProfiles } from "./member-profiles.js";
import type { MemberRecoveryUse } from "./member-recovery-use-contract.js";
import { describeMemberDevices } from "./membership-views.js";

export async function retainMemberRecoveryUses(
  previous: StoredClaw | undefined,
  candidate: StoredClaw,
  profiles: OpenClawIdMemberProfiles,
  memberRolesEnabled: () => boolean,
  requestedRoles?: ReadonlyMap<string, string>,
): Promise<{ record: StoredClaw; roles: PreparedMemberRole[]; assertCurrent: () => void }> {
  const retained = await retainMemberProfiles(
    previous,
    candidate,
    profiles,
    memberRolesEnabled,
    requestedRoles,
  );
  const next = retained.record;
  const state = next.authority;
  const uses: MemberRecoveryUse[] = [];
  if (!state && next.client_trust) {
    for (const s of next.client_trust.subjects) {
      if (!s.member) {
        continue;
      }
      const { accountId } = s.registration;
      const known = previous?.client_trust?.subjects.flatMap((old) => old.devices) ?? [];
      for (const device of s.devices) {
        // Only a kit re-enrolls a listed peer, and that entry can keep its original approver.
        const usedKit =
          device.approvedBy === "kit" || known.some((d) => d.peerKey === device.peerKey);
        if (!usedKit || known.some((d) => d.operationId === device.operationId)) {
          continue;
        }
        const profile = (await profiles.read([accountId]))[accountId];
        uses.push({
          seq: next.client_trust.revision,
          accountId,
          memberName: profile?.displayName || profile?.email || accountId,
          deviceLabel: device.label ?? "Device",
          peerKey: device.peerKey,
          peerFp: await fingerprint(device.peerKey),
          usedAt: Math.floor(device.enrolledAtMs / 1000),
        });
      }
    }
  }
  for (const [accountId, member] of Object.entries(state?.members ?? {})) {
    const recoveredPeers = member.peer_keys.filter(
      (peerKey) =>
        member.devices?.[peerKey]?.approved_by?.kind === "member_recovery_kit" &&
        !previous?.authority?.members[accountId]?.peer_keys.includes(peerKey),
    );
    if (!recoveredPeers.length) {
      continue;
    }
    for (const device of await describeMemberDevices(member)) {
      const peerKey = device.peer_key;
      if (!recoveredPeers.includes(peerKey)) {
        continue;
      }
      const usedAt = member.last_seen[peerKey];
      if (usedAt === undefined) {
        throw new Error("A recovered member browser must have an admission time");
      }
      const profile = (await profiles.read([accountId]))[accountId];
      uses.push({
        seq: state!.seq,
        accountId,
        memberName: profile?.displayName || profile?.email || accountId,
        deviceLabel: device.label,
        peerKey,
        peerFp: await fingerprint(peerKey),
        usedAt,
      });
    }
  }
  return {
    ...retained,
    record: uses.length
      ? { ...next, member_recovery_uses: [...(next.member_recovery_uses ?? []), ...uses] }
      : next,
  };
}
