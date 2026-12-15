import type { AuthorityState } from "../../../packages/openclaw-id-protocol/src/index.js";
import type { ScheduledWorkImpact } from "../../cron/service/openclaw-id-impact.js";
import type { AuthorityRefusal } from "./authority-result.js";
import type { StoredClaw } from "./claw-store.js";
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
