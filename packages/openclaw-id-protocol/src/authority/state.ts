// Reference model of the Gateway's membership authority (owner-key spec section 7).
// Pure and in-memory: the Gateway owns persistence, transport and side effects; it can
// use these rules directly or must pass the same acceptance tests.
import { bytesToHex } from "../bytes.js";
import type { HybridIdentityKeySet } from "../hybrid-identity.js";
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

/**
 * How a write reached the Gateway.
 * - `tunnel`: from an authenticated device over the iroh tunnel (relayed or direct path).
 * - `local_operator`: authenticated **direct loopback** (never traffic from the tunnel child).
 *   The Gateway also uses it for the link ceremony alone when an admin with a verified personal
 *   identity runs it directly (never through the tunnel or the mailbox).
 * - `mailbox`: through Discovery's per-claw mailbox.
 */
export type Channel = "tunnel" | "local_operator" | "mailbox";

/** Who approved an owner device: R (the recovery kit), or the fingerprint of an owner device. */
export type OwnerApprover = "root" | KeyFingerprint;

/** An owner device on this claw's allowlist. */
export type OwnerDeviceRecord = {
  cert: SignedStatement<"OwnerDeviceCert">;
  /**
   * Capabilities the Gateway granted: the certificate's caps, accepted only within its signer's
   * recorded caps (R may grant any). Signing checks and the snapshot read these, not the cert.
   */
  caps: OwnerCapability[];
  /** Who signed its certificate: R, or an owner device listed here at the time. */
  approved_by: OwnerApprover;
  /** Last tunnel admission of any of its peer keys (or when it was added), unix seconds. */
  last_seen: UnixSeconds;
  /**
   * The membership seq at which the device was listed; re-adding it while listed keeps it. A
   * revocation signed at an earlier seq does not cover it. Absent on records written before
   * listing seqs existed, which count as listed at 0.
   */
  listed_seq?: number;
  /** Per entry of `cert.body.peer_keys`, the seq at which that key was listed here (absent: 0). */
  peer_listed_seq?: number[];
};

/** Who admitted a member device to this claw. */
export type MemberDeviceApprover =
  | { kind: "invite"; invite_id: string }
  | { kind: "owner"; by: "root" | KeyFingerprint }
  | { kind: "member_device"; device_fp: KeyFingerprint }
  | { kind: "member_recovery_kit"; device_fp: KeyFingerprint };

/** A member's signing key and untrusted display label, attached to its peer key. */
export type MemberDevice = {
  device_pub: Ed25519PublicKey;
  label: string;
  approved_by: MemberDeviceApprover;
};

/** A member and the browsers (peer keys) they use at this claw. */
export type MemberRecord = {
  role: MemberRole;
  /** One offline recovery-only signing device; never a browsing peer key. */
  recovery_kit?: { device_pub: Ed25519PublicKey; saved_at: UnixSeconds };
  devices?: Partial<Record<IrohEndpointKey, MemberDevice>>;
  peer_keys: IrohEndpointKey[];
  /** Last tunnel admission per peer key (or when it was added), unix seconds. */
  last_seen: Partial<Record<IrohEndpointKey, UnixSeconds>>;
  /**
   * Per entry of `peer_keys`, the membership seq at which that browser was listed; re-adding a
   * listed browser keeps it. Absent entries predate listing seqs and count as listed at 0.
   */
  listed_seq?: number[];
};

/** A registered invite. `proof_key` is hex and never leaves the Gateway. */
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
  /**
   * Who registered it: R, or the owner device's fingerprint. Removing that device deletes the
   * invite while it is still open. Absent on invites registered before this was recorded.
   */
  created_by?: OwnerApprover;
  /** Approved redemption identity, retained only for this invite's lifetime to recognize replays. */
  approved?: {
    account_id: string;
    device_pub: Ed25519PublicKey;
    peer_key: IrohEndpointKey;
  };
};

/**
 * An admitted node; it has no account, role, owner capabilities or approval descendants. It was
 * approved either from a node invite (`invite_id`) or together with an owner device
 * (`owner_device`), whose removal removes it and whose certificate bounds its lifetime.
 */
export type NodeRecord = {
  description: NodeRedemptionBody["description"];
  label: string;
  listed_seq: number;
  added_by: OwnerApprover;
  /** Last authenticated tunnel activity/admission (or initial approval). */
  last_seen: UnixSeconds;
  invite_id?: string;
  /** The owner device this node belongs to, by fingerprint of its D. */
  owner_device?: KeyFingerprint;
};

/** Separate invite class; member proofs can never redeem it. */
export type NodeInviteRecord = {
  cap: NodeInviteCapBody;
  proof_key: string;
  status: "open" | "pending" | "consumed";
  pending: Pick<NodeRedemptionBody, "peer_key" | "requested_at" | "description"> | null;
  created_by: OwnerApprover;
};

/** The Gateway's membership state for one claw. */
export type AuthorityState = {
  claw_id: string;
  /** The root R pinned at linking. Only an owner reset on the machine replaces it (enrollment.md). */
  anchor: TrustAnchor;
  /** Monotonic membership seq; a MembershipChange must carry seq + 1. */
  seq: number;
  /** Opt-in identity upgrades. Removed keys retain their floor; these records grant no access. */
  identity_key_sets?: Partial<Record<Ed25519PublicKey, HybridIdentityKeySet>>;
  /** The owner allowlist, by fingerprint of the device key D. */
  owner_devices: Record<KeyFingerprint, OwnerDeviceRecord>;
  members: Record<string, MemberRecord>;
  invites: Record<string, InviteRecord>;
  nodes: Record<IrohEndpointKey, NodeRecord>;
  node_invites: Record<string, NodeInviteRecord>;
};

/** Side effects the Gateway must perform after a write. */
export type AuthorityEvent =
  | { type: "identity_floor_changed"; device_pub: Ed25519PublicKey }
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

/** Refusal codes: verification failures plus authority rules. */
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

/** Result of a write. A refusal leaves the state unchanged and asks for no side effects. */
export type AuthorityResult =
  | { ok: true; status: "applied" | "pending"; state: AuthorityState; events: AuthorityEvent[] }
  | {
      ok: false;
      code: AuthorityErrorCode;
      detail: string;
      state: AuthorityState;
      events: AuthorityEvent[];
    };

/** Builds an accepted write: the new state and the effects the Gateway must perform. */
export function applied(state: AuthorityState, events: AuthorityEvent[] = []): AuthorityResult {
  return { ok: true, status: "applied", state, events };
}

/** Builds a refusal that changes nothing. */
export function refuse(
  state: AuthorityState,
  code: AuthorityErrorCode,
  detail: string,
): AuthorityResult {
  return { ok: false, code, detail, state, events: [] };
}

/** Tolerated clock skew for a certificate's `issued_at`, as in statement verification. */
export const CERT_CLOCK_SKEW_SECONDS = 300;

/**
 * Why an owner device certificate is outside its validity window at `now`, or
 * null when it is valid: issued in the future (beyond the clock skew) or expired.
 */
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

/**
 * "Make reachable" (spec section 4): pin R for good. Only on the `local_operator` channel,
 * never over the tunnel, even though tunnel traffic reaches the Gateway on loopback.
 */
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

/**
 * True when an owner device's certificate is, at `now`, within its validity window.
 * Listed devices are the allowlist; nothing else is consulted.
 */
export function isOwnerDeviceActive(record: OwnerDeviceRecord, now: UnixSeconds): boolean {
  return certificateWindowError(record.cert.body, now) === null;
}

/** Owner devices active at `now`. */
export function activeOwnerDevices(state: AuthorityState, now: UnixSeconds): OwnerDeviceRecord[] {
  return Object.values(state.owner_devices).filter((record) => isOwnerDeviceActive(record, now));
}

/** The current owner set as a verifier lookup: an active device's capabilities, by key. */
export function ownerLookup(state: AuthorityState, now: UnixSeconds): OwnerDeviceLookup {
  const caps = new Map(
    activeOwnerDevices(state, now).map((record) => [record.cert.body.device_pub, record.caps]),
  );
  return (devicePub) => caps.get(devicePub);
}

/** Own member rows only. `constructor` and other inherited names are not members. */
export function ownMember(
  members: AuthorityState["members"],
  accountId: string,
): MemberRecord | undefined {
  return Object.hasOwn(members, accountId) ? members[accountId] : undefined;
}

/** Listed member signing keys. A peer without device metadata has no signing authority. */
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

/** Whether raw key bytes are reserved for an offline member recovery device. */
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

/**
 * The earliest moment after `now` at which a currently active owner device stops being
 * active because its certificate expires, or null if none expires. The Gateway closes
 * such a device's sessions at that boundary.
 */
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

/**
 * Tunnel admission (the tunnel child asks this for every connection): the peer key
 * belongs to a member, an active owner device, or a node whose bound owner is active.
 * Invite-enrolled nodes have independent lifetimes. Discovery is not consulted,
 * so a withheld or delayed snapshot cannot keep a removed key admitted.
 */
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

/** Whether an admitted W has only node authority (Gateway builds a node principal). */
export function isNode(state: AuthorityState, peerKey: IrohEndpointKey): boolean {
  return state.nodes[peerKey] !== undefined;
}

/** The snapshot body the Gateway signs with K_gw and publishes to Discovery: current state only. */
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

/** Hex encoding used for stored proof keys. */
export function proofKeyHex(proofKey: Uint8Array): string {
  return bytesToHex(proofKey);
}
