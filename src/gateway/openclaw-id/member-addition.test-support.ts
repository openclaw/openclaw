import type { MembershipTarget } from "../../../packages/openclaw-id-protocol/src/index.js";

type MemberAddition = Extract<MembershipTarget, { op: "add" }>;

export function memberAddition(
  accountId: string,
  role: string,
  peerKeys: MemberAddition["peer_keys"],
  inviteId: string | null,
): MemberAddition {
  return { op: "add", account_id: accountId, role, peer_keys: peerKeys, invite_id: inviteId };
}
