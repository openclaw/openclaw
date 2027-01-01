import { bytesToHex } from "../bytes.js";
import {
  rawPublicKey,
  type Ed25519PublicKey,
  type IrohEndpointKey,
  type KeyFingerprint,
} from "../keys.js";
import type {
  OwnerCapability,
  InviteCapBody,
  NodeInviteCapBody,
  NodeRedemptionBody,
  MemberRole,
  MembershipSnapshotBody,
  OwnerDeviceCertBody,
  SignedStatement,
  UnixSeconds,
} from "../statements/types.js";
import type {
  MemberDeviceLookup,
  OwnerDeviceLookup,
  TrustAnchor,
  VerifyErrorCode,
} from "../statements/verify.js";
import { SUPPORTED_DESCRIPTOR_VERSIONS, SUPPORTED_STATEMENT_VERSIONS } from "../version.js";

export type Channel = "tunnel" | "local_operator" | "mailbox";

export type OwnerApprover = "root" | KeyFingerprint;

export type OwnerDeviceRecord = {
  cert: SignedStatement<"OwnerDeviceCert">;
  caps: OwnerCapability[];
  approved_by: OwnerApprover;
  last_seen: UnixSeconds;
  listed_seq?: number;
  peer_listed_seq?: number[];
};

export type MemberDeviceApprover =
  | { kind: "invite"; invite_id: string }
  | { kind: "owner"; by: "root" | KeyFingerprint }
  | { kind: "member_device"; device_fp: KeyFingerprint }
  | { kind: "member_recovery_kit"; device_fp: KeyFingerprint };

export type MemberDevice = {
  device_pub: Ed25519PublicKey;
  label: string;
  approved_by: MemberDeviceApprover;
};

export type MemberRecord = {
  role: MemberRole;
  recovery_kit?: { device_pub: Ed25519PublicKey; saved_at: UnixSeconds };
  devices?: Partial<Record<IrohEndpointKey, MemberDevice>>;
  peer_keys: IrohEndpointKey[];
  last_seen: Partial<Record<IrohEndpointKey, UnixSeconds>>;
  listed_seq?: number[];
};

export type InviteRecord = {
  cap: InviteCapBody;
  proof_key: string;
  status: "open" | "pending" | "consumed";
  pending: {
    account_id: string;
    device_pub: Ed25519PublicKey;
    label: string;
    peer_key: IrohEndpointKey;
    requested_at: UnixSeconds;
  } | null;
  created_by?: OwnerApprover;
  approved?: {
    account_id: string;
    device_pub: Ed25519PublicKey;
    peer_key: IrohEndpointKey;
  };
};

export type NodeRecord = {
  description: NodeRedemptionBody["description"];
  label: string;
  listed_seq: number;
  added_by: OwnerApprover;
  last_seen: UnixSeconds;
  invite_id?: string;
  owner_device?: KeyFingerprint;
};

export type NodeInviteRecord = {
  cap: NodeInviteCapBody;
  proof_key: string;
  status: "open" | "pending" | "consumed";
  pending: Pick<NodeRedemptionBody, "peer_key" | "requested_at" | "description"> | null;
  created_by: OwnerApprover;
};

export type AuthorityState = {
  claw_id: string;
  anchor: TrustAnchor;
  seq: number;
  owner_devices: Record<KeyFingerprint, OwnerDeviceRecord>;
  members: Record<string, MemberRecord>;
  invites: Record<string, InviteRecord>;
  nodes: Record<IrohEndpointKey, NodeRecord>;
  node_invites: Record<string, NodeInviteRecord>;
};

export type AuthorityEvent =
  | { type: "disconnect"; peer_keys: IrohEndpointKey[] }
  | { type: "invalidate_tokens"; peer_keys: IrohEndpointKey[] }
  | { type: "remove_node_pairings"; peer_keys: IrohEndpointKey[] }
  | { type: "cancel_runs"; account_id: string }
  | {
      type: "notify_owners";
      event:
        | "kit_used"
        | "redemption_pending"
        | "redemption_resolved"
        | "rebind"
        | "member_device_added";
      ref: string;
    }
  | { type: "publish_snapshot" };

export type AuthorityErrorCode =
  | VerifyErrorCode
  | "not_direct"
  | "not_local_operator"
  | "seq_conflict"
  | "invite_unknown"
  | "invite_used"
  | "invite_not_pending"
  | "target_mismatch"
  | "limit_reached"
  | "unsupported";

export type AuthorityResult =
  | { ok: true; status: "applied" | "pending"; state: AuthorityState; events: AuthorityEvent[] }
  | {
      ok: false;
      code: AuthorityErrorCode;
      detail: string;
      state: AuthorityState;
      events: AuthorityEvent[];
    };

export function applied(state: AuthorityState, events: AuthorityEvent[] = []): AuthorityResult {
  return { ok: true, status: "applied", state, events };
}

export function refuse(
  state: AuthorityState,
  code: AuthorityErrorCode,
  detail: string,
): AuthorityResult {
  return { ok: false, code, detail, state, events: [] };
}

export const CERT_CLOCK_SKEW_SECONDS = 300;

export function certificateWindowError(
  body: Pick<OwnerDeviceCertBody, "issued_at" | "expires_at">,
  now: UnixSeconds,
): { code: "not_yet_valid" | "expired"; detail: string } | null {
  if (body.issued_at > now + CERT_CLOCK_SKEW_SECONDS) {
    return { code: "not_yet_valid", detail: "certificate is issued in the future" };
  }
  if (body.expires_at !== null && body.expires_at <= now) {
    return { code: "expired", detail: "certificate expired" };
  }
  return null;
}

export function linkClaw(
  input: { claw_id: string; root_pub: Ed25519PublicKey },
  channel: Channel,
): { ok: true; state: AuthorityState } | { ok: false; code: "not_local_operator" } {
  if (channel !== "local_operator") {
    return { ok: false, code: "not_local_operator" };
  }
  return {
    ok: true,
    state: {
      claw_id: input.claw_id,
      anchor: { root_pub: input.root_pub },
      seq: 0,
      owner_devices: {},
      members: {},
      invites: {},
      nodes: {},
      node_invites: {},
    },
  };
}

export function isOwnerDeviceActive(record: OwnerDeviceRecord, now: UnixSeconds): boolean {
  return certificateWindowError(record.cert.body, now) === null;
}

export function activeOwnerDevices(state: AuthorityState, now: UnixSeconds): OwnerDeviceRecord[] {
  return Object.values(state.owner_devices).filter((record) => isOwnerDeviceActive(record, now));
}

export function ownerLookup(state: AuthorityState, now: UnixSeconds): OwnerDeviceLookup {
  const caps = new Map(
    activeOwnerDevices(state, now).map((record) => [record.cert.body.device_pub, record.caps]),
  );
  return (devicePub) => caps.get(devicePub);
}

export function ownMember(
  members: AuthorityState["members"],
  accountId: string,
): MemberRecord | undefined {
  return Object.hasOwn(members, accountId) ? members[accountId] : undefined;
}

export function memberLookup(state: AuthorityState): MemberDeviceLookup {
  return (devicePub) => {
    for (const [account_id, member] of Object.entries(state.members)) {
      if (member.recovery_kit?.device_pub === devicePub) {
        return { account_id, recovery_only: true };
      }
      const peer_key = member.peer_keys.find(
        (peer) => member.devices?.[peer]?.device_pub === devicePub,
      );
      if (peer_key) {
        return { account_id, peer_key };
      }
    }
    return undefined;
  };
}

export function isMemberRecoveryKey(
  state: AuthorityState,
  key: Ed25519PublicKey | IrohEndpointKey,
): boolean {
  const raw = bytesToHex(rawPublicKey(key));
  return Object.values(state.members).some(
    (member) =>
      member.recovery_kit && bytesToHex(rawPublicKey(member.recovery_kit.device_pub)) === raw,
  );
}

export function nextOwnerExpiry(state: AuthorityState, now: UnixSeconds): UnixSeconds | null {
  let next: UnixSeconds | null = null;
  for (const record of activeOwnerDevices(state, now)) {
    const expiresAt = record.cert.body.expires_at;
    if (expiresAt !== null && (next === null || expiresAt < next)) {
      next = expiresAt;
    }
  }
  return next;
}

export function isAdmitted(
  state: AuthorityState,
  peerKey: IrohEndpointKey,
  now: UnixSeconds,
): boolean {
  const node = state.nodes[peerKey];
  if (node) {
    if (!node.owner_device) {
      return true;
    }
    const owner = state.owner_devices[node.owner_device];
    return owner !== undefined && isOwnerDeviceActive(owner, now);
  }
  if (Object.values(state.members).some((member) => member.peer_keys.includes(peerKey))) {
    return true;
  }
  return activeOwnerDevices(state, now).some((record) =>
    record.cert.body.peer_keys.includes(peerKey),
  );
}

export function isNode(state: AuthorityState, peerKey: IrohEndpointKey): boolean {
  return state.nodes[peerKey] !== undefined;
}

export function snapshotBody(
  state: AuthorityState,
  bindingSeq: number,
  now: UnixSeconds,
): MembershipSnapshotBody {
  const active = activeOwnerDevices(state, now);
  return {
    claw_id: state.claw_id,
    seq: state.seq,
    binding_seq: bindingSeq,
    owner_devices: active
      .map((record) => ({
        device_pub: record.cert.body.device_pub,
        caps: [...record.caps].toSorted(),
      }))
      .toSorted((a, b) => a.device_pub.localeCompare(b.device_pub)),
    owner_peer_keys: [
      ...new Set(active.flatMap((record) => record.cert.body.peer_keys)),
    ].toSorted(),
    // SAFETY: nodes is keyed by IrohEndpointKey; Object.keys widens keys to string.
    node_peer_keys: (Object.keys(state.nodes) as IrohEndpointKey[])
      .filter((key) => isAdmitted(state, key, now))
      .toSorted(),
    members: Object.entries(state.members)
      .map(([account_id, member]) => ({
        account_id,
        role: member.role,
        peer_keys: member.peer_keys,
      }))
      .toSorted((a, b) => a.account_id.localeCompare(b.account_id)),
    protocols: {
      statement: [...SUPPORTED_STATEMENT_VERSIONS],
      descriptor: [...SUPPORTED_DESCRIPTOR_VERSIONS],
    },
    issued_at: now,
  };
}

export function proofKeyHex(proofKey: Uint8Array): string {
  return bytesToHex(proofKey);
}
