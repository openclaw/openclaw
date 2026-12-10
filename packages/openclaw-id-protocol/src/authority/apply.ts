// Write rules of the reference membership authority: who may change what, over which channel.
import { hexToBytes } from "../bytes.js";
import {
  hybridIdentityDigest,
  hybridIdentityEd25519Signer,
  hybridIdentityPlanDigest,
  hybridIdentitySigningInput,
  parseHybridIdentityStatement,
  verifyHybridIdentityEnvelope,
  type MlDsa87Verifier,
} from "../hybrid-identity.js";
import { inviteSecretHash, verifyInviteRedemption, type AssertedIdentity } from "../invites.js";
import { canonicalize } from "../jcs.js";
import {
  fingerprint,
  formatIrohEndpointKey,
  rawPublicKey,
  type IrohEndpointKey,
  type KeyFingerprint,
} from "../keys.js";
import {
  MAX_INVITES,
  MAX_MEMBER_PEER_KEYS,
  MAX_MEMBERS,
  MAX_OWNER_DEVICE_PEER_KEYS,
  MAX_OWNER_DEVICES,
  type SignedStatement,
  type UnixSeconds,
} from "../statements/types.js";
import { parseStatement } from "../statements/validate.js";
import {
  authorizeOwnerSigningKey,
  verifyOwnerStatement,
  type Authority,
  type VerifyOptions,
} from "../statements/verify.js";
import {
  approvalDescendants,
  memberDeviceDescendants,
  ownerDeviceListedSeq,
  peerKeyListedSeq,
  withoutMemberPeerKeys,
} from "./allowlist.js";
import { inviteLifetimeError, withoutSpentInvites } from "./invite-retention.js";
import { addMemberDevice, deviceSigningKeyListed, setMemberRecoveryKit } from "./member-devices.js";
import { addNode, bindOwnerDeviceNode, nodeRemovalEvents, withoutNodes } from "./nodes.js";
import { applyRevocation } from "./revocation.js";
import {
  applied,
  certificateWindowError,
  ownerLookup,
  memberLookup,
  ownMember,
  isMemberRecoveryKey,
  proofKeyHex,
  refuse,
  type AuthorityEvent,
  type AuthorityResult,
  type AuthorityState,
  type Channel,
  type MemberRecord,
  type OwnerApprover,
  type OwnerDeviceRecord,
} from "./state.js";

/** Context of one write. */
export type WriteContext = {
  channel: Channel;
  now: UnixSeconds;
  hybridIdentity?: { verify: MlDsa87Verifier; storeId: string; admissionDigest: string };
};

function verifyOptions(state: AuthorityState, now: UnixSeconds): VerifyOptions {
  return { now, owners: ownerLookup(state, now), members: memberLookup(state) };
}

// Mailbox policy (spec sections 6 and 7): through Discovery, only root-signed statements,
// revocations, redemption requests and recovery-only member approvals. Browser approvals are direct.
function mailboxAllows(statement: SignedStatement, authority: Authority): boolean {
  return (
    statement.type === "Revocation" ||
    authority.kind === "root" ||
    (authority.kind === "member_recovery_kit" &&
      statement.type === "MembershipChange" &&
      // SAFETY: parseStatement validated the body for the checked MembershipChange type.
      (statement as SignedStatement<"MembershipChange">).body.target.op === "add_member_device")
  );
}

/**
 * Applies a signed statement (MembershipChange or Revocation). InviteCaps use
 * `registerInvite` and redemptions use `submitRedemption`.
 */
export async function submitStatement(
  state: AuthorityState,
  input: unknown,
  context: WriteContext,
): Promise<AuthorityResult> {
  if (typeof input === "string") {
    return submitHybridIdentityStatement(state, input, context);
  }
  const parsed = parseStatement(input);
  if (!parsed.ok) {
    return refuse(state, parsed.code, parsed.detail);
  }
  const statement = parsed.statement;
  switch (statement.type) {
    case "MembershipChange":
    case "Revocation":
      return applyOwnerStatement(
        state,
        // SAFETY: parseStatement validated the body against the schema for `statement.type`.
        statement as SignedStatement<"MembershipChange" | "Revocation">,
        context,
      );
    default:
      return refuse(
        state,
        "unsupported",
        `${statement.type} is not written through submitStatement`,
      );
  }
}

async function submitHybridIdentityStatement(
  state: AuthorityState,
  input: string,
  context: WriteContext,
): Promise<AuthorityResult> {
  if (!context.hybridIdentity) {
    return refuse(state, "unsupported", "hybrid identity evaluation is not enabled");
  }
  const parsed = parseHybridIdentityStatement(input);
  if (!parsed.ok) {
    return refuse(state, parsed.code, parsed.detail);
  }
  const statement = parsed.statement;
  if (!(await verifyHybridIdentityEnvelope(statement, context.hybridIdentity.verify))) {
    return refuse(state, "bad_signature", "hybrid identity signatures do not verify");
  }
  const signer = hybridIdentityEd25519Signer(statement);
  const authorized = authorizeOwnerSigningKey(
    { signer, type: "MembershipChange", membershipOp: statement.body.target.op },
    state.anchor,
    verifyOptions(state, context.now),
  );
  if (!authorized.ok) {
    return refuse(state, authorized.code, authorized.detail);
  }
  if (authorized.authority.kind !== "owner_device" || context.channel === "mailbox") {
    return refuse(state, "not_direct", "an existing owner device binds its own identity directly");
  }
  const { body } = statement;
  const target = body.target;
  if (
    body.claw_id !== state.claw_id ||
    target.root_pub !== state.anchor.root_pub ||
    target.device_pub !== signer ||
    target.store_id !== context.hybridIdentity.storeId
  ) {
    return refuse(
      state,
      "target_mismatch",
      "hybrid identity plan names another identity or physical store",
    );
  }
  const digest = await hybridIdentityDigest(
    hybridIdentitySigningInput(statement.type, body, statement.signers),
  );
  if (
    Object.values(state.identity_key_sets ?? {}).some(
      (entry) =>
        entry &&
        ((entry.operation_id === target.operation_id && entry.digest !== digest) ||
          (entry.floor_operation?.operation_id === target.operation_id &&
            entry.floor_operation.digest !== digest)),
    )
  ) {
    return refuse(state, "target_mismatch", "operation ID already names different signed bytes");
  }
  const existing = state.identity_key_sets?.[signer];
  if (target.op === "set_identity_floor") {
    if (
      !existing ||
      canonicalize(existing.signers) !== canonicalize(statement.signers) ||
      existing.plan_digest !== target.plan_digest
    ) {
      return refuse(state, "target_mismatch", "floor names another key set");
    }
    if (
      existing.floor_operation?.operation_id === target.operation_id &&
      existing.floor_operation.digest === digest
    ) {
      return applied(state);
    }
    if (target.admission_digest !== context.hybridIdentity.admissionDigest) {
      return refuse(state, "not_direct", "owner admission changed");
    }
    if (Math.abs(context.now - body.issued_at) > 300) {
      return refuse(state, "expired", "hybrid identity approval expired");
    }
    if (existing.floor === "ed25519-ml-dsa-87") {
      return refuse(state, "target_mismatch", "hybrid identity floor already committed");
    }
    const recovery = existing.recovery;
    if (
      !recovery ||
      recovery.membership_seq !== state.seq ||
      recovery.plan_digest !== target.plan_digest ||
      recovery.source_digest !== target.recovery_source_digest ||
      recovery.store_id !== target.store_id ||
      context.now < recovery.observed_at ||
      context.now - recovery.observed_at > 900
    ) {
      return refuse(state, "bad_proof", "complete current owner recovery before raising the floor");
    }
    if (body.seq !== state.seq + 1) {
      return refuse(state, "seq_conflict", `expected seq ${state.seq + 1}`);
    }
    return applied(
      {
        ...state,
        seq: body.seq,
        identity_key_sets: {
          ...state.identity_key_sets,
          [signer]: {
            ...existing,
            floor: "ed25519-ml-dsa-87",
            floor_operation: { operation_id: target.operation_id, digest, seq: body.seq },
          },
        },
      },
      [{ type: "identity_floor_changed", device_pub: signer }, { type: "publish_snapshot" }],
    );
  }
  if (existing) {
    return existing.operation_id === target.operation_id && existing.digest === digest
      ? applied(state)
      : refuse(
          state,
          "target_mismatch",
          "identity already has a different hybrid identity binding",
        );
  }
  if (Math.abs(context.now - body.issued_at) > 300) {
    return refuse(state, "expired", "hybrid identity approval expired");
  }
  if (target.admission_digest !== context.hybridIdentity.admissionDigest) {
    return refuse(state, "not_direct", "owner admission changed");
  }
  if (body.seq !== state.seq + 1) {
    return refuse(state, "seq_conflict", `expected seq ${state.seq + 1}`);
  }
  if (Object.keys(state.identity_key_sets ?? {}).length >= 256) {
    return refuse(state, "limit_reached", "identity upgrade history is full");
  }
  const planDigest = await hybridIdentityPlanDigest({
    claw_id: state.claw_id,
    root_pub: state.anchor.root_pub,
    seq: body.seq,
    device_pub: signer,
    operation_id: target.operation_id,
    signers: statement.signers,
    store_id: target.store_id,
    admission_digest: target.admission_digest,
  });
  if (target.plan_digest !== planDigest) {
    return refuse(state, "target_mismatch", "identity upgrade plan changed");
  }
  return applied(
    {
      ...state,
      seq: body.seq,
      identity_key_sets: {
        ...state.identity_key_sets,
        [signer]: {
          signers: statement.signers,
          operation_id: target.operation_id,
          digest,
          plan_digest: target.plan_digest,
          store_id: target.store_id,
          admission_digest: target.admission_digest,
          bound_seq: body.seq,
          floor: "legacy1",
        },
      },
    },
    [{ type: "publish_snapshot" }],
  );
}

// Shared gate for owner-signed writes: verify, then channel rules, then dispatch.
async function applyOwnerStatement(
  state: AuthorityState,
  statement: SignedStatement<"MembershipChange" | "Revocation">,
  context: WriteContext,
): Promise<AuthorityResult> {
  const verified = await verifyOwnerStatement(
    statement,
    state.anchor,
    verifyOptions(state, context.now),
  );
  if (!verified.ok) {
    return refuse(state, verified.code, verified.detail);
  }
  if (
    context.channel === "mailbox" &&
    (!mailboxAllows(statement, verified.authority) ||
      (statement.type === "MembershipChange" &&
        // SAFETY: parseStatement validated the body for the checked MembershipChange type.
        (statement as SignedStatement<"MembershipChange">).body.target.op ===
          "set_member_recovery_kit"))
  ) {
    return refuse(
      state,
      "not_direct",
      "device-signed changes must reach the Gateway directly, not through Discovery",
    );
  }
  if (statement.type === "Revocation") {
    // SAFETY: SignedStatement is not a discriminated union; `type` fixes the validated body.
    return applyRevocation(state, statement as SignedStatement<"Revocation">);
  }
  return applyMembershipChange(
    state,
    // SAFETY: the branch above handled the only other member of the type union.
    statement as SignedStatement<"MembershipChange">,
    verified.authority,
    context,
  );
}

async function applyMembershipChange(
  state: AuthorityState,
  change: SignedStatement<"MembershipChange">,
  authority: Authority,
  context: WriteContext,
): Promise<AuthorityResult> {
  const body = change.body;
  if (body.claw_id !== state.claw_id) {
    return refuse(state, "wrong_claw", "change is for another claw");
  }
  if (body.seq !== state.seq + 1) {
    return refuse(state, "seq_conflict", `expected seq ${state.seq + 1}`);
  }
  const result = await applyTarget({ ...state, seq: body.seq }, body, authority, context);
  return result.ok ? result : { ...result, state };
}

// Dispatches a MembershipChange target. `state` already carries the new seq.
async function applyTarget(
  state: AuthorityState,
  body: SignedStatement<"MembershipChange">["body"],
  authority: Authority,
  context: WriteContext,
): Promise<AuthorityResult> {
  const target = body.target;
  switch (target.op) {
    case "set_member_recovery_kit":
      return setMemberRecoveryKit(state, target, authority, body.issued_at);
    case "add_member_device":
      return addMemberDevice(state, target, authority, context.now);
    case "add_node":
      if (authority.kind !== "root" && authority.kind !== "owner_device") {
        return refuse(state, "not_an_owner", "only an owner can add a node");
      }
      return addNode(state, target, authority, context.now);
    case "remove_node":
      if (!state.nodes[target.peer_key]) {
        return refuse(state, "target_mismatch", "unknown node");
      }
      return applied(withoutNodes(state, [target.peer_key]), nodeRemovalEvents([target.peer_key]));
    case "add":
      return addMember(state, target, context.now);
    case "remove": {
      const member = ownMember(state.members, target.account_id);
      if (!member) {
        return refuse(state, "target_mismatch", "unknown member");
      }
      const members = Object.fromEntries(
        Object.entries(state.members).filter(([account]) => account !== target.account_id),
      );
      return applied({ ...state, members }, [
        { type: "disconnect", peer_keys: member.peer_keys },
        { type: "invalidate_tokens", peer_keys: member.peer_keys },
        { type: "cancel_runs", account_id: target.account_id },
        { type: "publish_snapshot" },
      ]);
    }
    case "set_role": {
      const member = ownMember(state.members, target.account_id);
      if (!member) {
        return refuse(state, "target_mismatch", "unknown member");
      }
      return applied(
        {
          ...state,
          members: { ...state.members, [target.account_id]: { ...member, role: target.role } },
        },
        [{ type: "publish_snapshot" }],
      );
    }
    case "revoke_device":
      if (
        authority.kind === "member_device" &&
        (target.peer_key === authority.peer_key ||
          !ownMember(state.members, authority.account_id)?.peer_keys.includes(target.peer_key))
      ) {
        return refuse(
          state,
          "target_mismatch",
          "a member may revoke only another device of their own account",
        );
      }
      return applyRemovalOfPeer(state, target.peer_key, authority);
    case "add_owner_device":
      return addOwnerDevice(state, target, authority, context);
    case "deny_invite": {
      const nodeInvite = state.node_invites[target.invite_id];
      if (nodeInvite?.status === "pending") {
        return applied(
          {
            ...state,
            node_invites: {
              ...state.node_invites,
              [target.invite_id]: {
                ...nodeInvite,
                status: "consumed",
                pending: null,
              },
            },
          },
          [
            { type: "notify_owners", event: "redemption_resolved", ref: target.invite_id },
            { type: "publish_snapshot" },
          ],
        );
      }
      const invite = state.invites[target.invite_id];
      if (!invite || invite.status !== "pending") {
        return refuse(state, "invite_not_pending", "no pending redemption for this invite");
      }
      return applied(
        {
          ...state,
          invites: {
            ...state.invites,
            [target.invite_id]: { ...invite, status: "consumed", pending: null },
          },
        },
        // The seq moved: republish so clients that sign at the snapshot's seq + 1 stay current.
        [
          { type: "notify_owners", event: "redemption_resolved", ref: target.invite_id },
          { type: "publish_snapshot" },
        ],
      );
    }
    default:
      return refuse(state, "unsupported", "unknown membership operation");
  }
}

// Removes the member device and its approval descendants; the account stays listed.
async function applyRemovalOfPeer(
  state: AuthorityState,
  peer: IrohEndpointKey,
  authority: Authority,
): Promise<AuthorityResult> {
  const peers = [
    ...new Set(
      (
        await Promise.all(
          Object.values(state.members).map((member) => memberDeviceDescendants(member, peer)),
        )
      ).flat(),
    ),
  ];
  if (authority.kind === "member_device") {
    if (peers.includes(authority.peer_key)) {
      return refuse(
        state,
        "target_mismatch",
        "a member cannot revoke the signing device through its approver",
      );
    }
    if (
      Object.entries(state.members).some(
        ([account, member]) =>
          account !== authority.account_id && member.peer_keys.some((key) => peers.includes(key)),
      ) ||
      Object.values(state.owner_devices).some((owner) =>
        owner.cert.body.peer_keys.some((key) => peers.includes(key)),
      )
    ) {
      return refuse(
        state,
        "target_mismatch",
        "a member cannot revoke keys shared with another account or owner",
      );
    }
  }
  return applied(withoutMemberPeerKeys(state, peers), [
    { type: "disconnect", peer_keys: peers },
    { type: "invalidate_tokens", peer_keys: peers },
    { type: "publish_snapshot" },
  ]);
}

function addMember(
  state: AuthorityState,
  target: Extract<SignedStatement<"MembershipChange">["body"]["target"], { op: "add" }>,
  now: UnixSeconds,
): AuthorityResult {
  if (target.peer_keys.some((key) => state.nodes[key] || isMemberRecoveryKey(state, key))) {
    return refuse(state, "target_mismatch", "a node key cannot be a member key");
  }
  const existing = ownMember(state.members, target.account_id);
  if (!existing && Object.keys(state.members).length >= MAX_MEMBERS) {
    return refuse(state, "limit_reached", `a claw has at most ${MAX_MEMBERS} members`);
  }
  const peerKeys = [...new Set([...(existing?.peer_keys ?? []), ...target.peer_keys])];
  if (peerKeys.length > MAX_MEMBER_PEER_KEYS) {
    return refuse(
      state,
      "limit_reached",
      `a member has at most ${MAX_MEMBER_PEER_KEYS} devices at a claw`,
    );
  }
  const lastSeen = { ...existing?.last_seen };
  for (const key of target.peer_keys) {
    lastSeen[key] ??= now;
  }
  // A browser already listed anywhere keeps its earliest listing seq; a new one is listed at
  // this change's seq.
  const listedSeq = peerKeys.map((key) => peerKeyListedSeq(state, key) ?? state.seq);
  const member: MemberRecord = {
    ...existing,
    role: target.role,
    peer_keys: peerKeys,
    last_seen: lastSeen,
    listed_seq: listedSeq,
  };
  if (target.invite_id === null) {
    return applied({ ...state, members: { ...state.members, [target.account_id]: member } }, [
      { type: "publish_snapshot" },
    ]);
  }
  const invite = state.invites[target.invite_id];
  if (!invite || invite.status !== "pending" || !invite.pending) {
    return refuse(state, "invite_not_pending", "no pending redemption for this invite");
  }
  const pending = invite.pending;
  if (pending.account_id !== target.account_id || !target.peer_keys.includes(pending.peer_key)) {
    return refuse(state, "target_mismatch", "approval does not match the pending redemption");
  }
  if (target.role !== invite.cap.role) {
    return refuse(state, "target_mismatch", "approval's role differs from the invite's");
  }
  if (peerKeyListedSeq(state, pending.peer_key) !== undefined) {
    return refuse(state, "target_mismatch", "redemption peer key is already listed");
  }
  if (
    deviceSigningKeyListed(state, pending.device_pub) ||
    isMemberRecoveryKey(state, pending.device_pub)
  ) {
    return refuse(state, "target_mismatch", "device signing key is already listed");
  }
  member.devices = {
    ...member.devices,
    [pending.peer_key]: {
      device_pub: pending.device_pub,
      label: pending.label,
      approved_by: { kind: "invite", invite_id: target.invite_id },
    },
  };
  return applied(
    {
      ...state,
      members: { ...state.members, [target.account_id]: member },
      invites: {
        ...state.invites,
        [target.invite_id]: {
          ...invite,
          status: "consumed",
          pending: null,
          approved: {
            account_id: pending.account_id,
            device_pub: pending.device_pub,
            peer_key: pending.peer_key,
          },
        },
      },
    },
    [
      { type: "notify_owners", event: "redemption_resolved", ref: target.invite_id },
      { type: "publish_snapshot" },
    ],
  );
}

// Whether the certificate was signed by the same key as the change that carries it, so the
// change's current authority is the authority of the grant.
function signedByChangeSigner(
  state: AuthorityState,
  cert: SignedStatement<"OwnerDeviceCert">,
  authority: Authority,
): boolean {
  if (authority.kind === "root") {
    return cert.signer === state.anchor.root_pub;
  }
  return authority.kind === "owner_device" && cert.signer === authority.device_pub;
}

// Who a device listed by this change counts as approved by. A new device is approved by the
// change's signer. A listed device keeps its approver unless R re-anchors it, so a re-add by an
// owner device can never move a device out from under the device that approved it.
async function approverFor(
  existing: OwnerDeviceRecord | undefined,
  authority: Authority,
  cert: SignedStatement<"OwnerDeviceCert">,
): Promise<OwnerApprover> {
  if (authority.kind === "root") {
    return "root";
  }
  return existing ? existing.approved_by : await fingerprint(cert.signer);
}

// Whether an owner device may re-add the listed device `fp`: only itself or a device it approved,
// directly or through devices it approved, so whatever it changes (peer keys included) stays
// inside its own removal cascade.
async function mayReAdd(
  state: AuthorityState,
  authority: Authority,
  fp: KeyFingerprint,
): Promise<boolean> {
  if (authority.kind === "root") {
    return true;
  }
  if (authority.kind !== "owner_device") {
    return false;
  }
  return approvalDescendants(state, await fingerprint(authority.device_pub)).includes(fp);
}

// The certificate must be signed by the change's signer: R or a current owner device with
// approve_device. An owner device may grant only caps it holds (R may grant any), may re-add only
// devices in its own approval subtree, and only R may raise a listed device's caps. The Gateway records the granted caps and the approver. At most
// MAX_OWNER_DEVICES devices are listed. A `node` in the same change is bound to the device.
async function addOwnerDevice(
  state: AuthorityState,
  target: Extract<
    SignedStatement<"MembershipChange">["body"]["target"],
    { op: "add_owner_device" }
  >,
  authority: Authority,
  context: WriteContext,
): Promise<AuthorityResult> {
  const cert = target.cert;
  const verified = await verifyOwnerStatement(
    cert,
    state.anchor,
    verifyOptions(state, context.now),
  );
  if (!verified.ok) {
    return refuse(state, verified.code, `certificate: ${verified.detail}`);
  }
  // A certificate signed by anyone else (for example, an old R-signed certificate carried by an
  // owner device's change) would grant with authority the change's signer does not hold now.
  if (!signedByChangeSigner(state, cert, authority)) {
    return refuse(state, "wrong_signer", "certificate must be signed by the change's signer");
  }
  const window = certificateWindowError(cert.body, context.now);
  if (window) {
    return refuse(state, window.code, `certificate: ${window.detail}`);
  }
  if (cert.body.peer_keys.length > MAX_OWNER_DEVICE_PEER_KEYS) {
    return refuse(
      state,
      "limit_reached",
      `an owner device has at most ${MAX_OWNER_DEVICE_PEER_KEYS} peer keys`,
    );
  }
  if (
    [formatIrohEndpointKey(rawPublicKey(cert.body.device_pub)), ...cert.body.peer_keys].some(
      (key) => state.nodes[key] || isMemberRecoveryKey(state, key),
    )
  ) {
    return refuse(state, "target_mismatch", "a node key cannot be an owner device key");
  }
  const fp = await fingerprint(cert.body.device_pub);
  const existing = state.owner_devices[fp];
  if (existing && !(await mayReAdd(state, authority, fp))) {
    return refuse(
      state,
      "target_mismatch",
      "an owner device may re-add only itself or a device it approved",
    );
  }
  // verifyOwnerStatement already held the grant within the signing device's recorded caps.
  // Re-adding a listed device through an owner device never raises what it already holds.
  if (
    existing &&
    authority.kind !== "root" &&
    !cert.body.caps.every((cap) => existing.caps.includes(cap))
  ) {
    return refuse(
      state,
      "caps_escalation",
      "re-adding an owner device cannot raise its capabilities; only the recovery kit can",
    );
  }
  if (!existing && Object.keys(state.owner_devices).length >= MAX_OWNER_DEVICES) {
    return refuse(
      state,
      "limit_reached",
      `a claw has at most ${MAX_OWNER_DEVICES} owner devices; remove one to add another`,
    );
  }
  // A device already listed keeps its listing seq, and each peer key already listed anywhere
  // keeps its earliest one, so re-adding a device never moves it out of reach of a revocation
  // already signed.
  const record: OwnerDeviceRecord = {
    cert,
    caps: [...cert.body.caps],
    approved_by: await approverFor(existing, authority, cert),
    last_seen: context.now,
    listed_seq: existing ? ownerDeviceListedSeq(existing) : state.seq,
    peer_listed_seq: cert.body.peer_keys.map((key) => peerKeyListedSeq(state, key) ?? state.seq),
  };
  // A re-add replaces the device's peer keys: tear down every old key the new cert drops.
  const dropped = (existing?.cert.body.peer_keys ?? []).filter(
    (key) => !cert.body.peer_keys.includes(key),
  );
  const events: AuthorityEvent[] = [
    ...(dropped.length > 0
      ? [
          { type: "disconnect" as const, peer_keys: dropped },
          { type: "invalidate_tokens" as const, peer_keys: dropped },
        ]
      : []),
    { type: "publish_snapshot" },
  ];
  if (authority.kind === "root" && context.channel === "mailbox") {
    events.push({ type: "notify_owners", event: "kit_used", ref: fp });
  }
  const listed = { ...state, owner_devices: { ...state.owner_devices, [fp]: record } };
  if (!target.node) {
    return applied(listed, events);
  }
  const approver: OwnerApprover =
    authority.kind === "root" ? "root" : await fingerprint(cert.signer);
  const bound = bindOwnerDeviceNode(listed, fp, target.node, approver, context.now);
  return bound.ok ? applied(bound.state, [...bound.events, ...events]) : { ...bound, state };
}

/** Registers an InviteCap with its proof key. Owner devices do this directly at the Gateway. */
export async function registerInvite(
  state: AuthorityState,
  input: unknown,
  proofKey: Uint8Array,
  context: WriteContext,
): Promise<AuthorityResult> {
  const parsed = parseStatement(input, "InviteCap");
  if (!parsed.ok) {
    return refuse(state, parsed.code, parsed.detail);
  }
  if (context.channel === "mailbox") {
    return refuse(state, "not_direct", "invites are registered directly at the Gateway");
  }
  const verified = await verifyOwnerStatement(
    parsed.statement,
    state.anchor,
    verifyOptions(state, context.now),
  );
  if (!verified.ok) {
    return refuse(state, verified.code, verified.detail);
  }
  const cap = parsed.statement.body;
  if (cap.claw_id !== state.claw_id) {
    return refuse(state, "wrong_claw", "invite is for another claw");
  }
  if ((await inviteSecretHash(proofKey)) !== cap.secret_hash) {
    return refuse(state, "bad_proof", "proof key does not match secret_hash");
  }
  const lifetime = inviteLifetimeError(cap.expires_at, context.now);
  if (lifetime) {
    return refuse(state, lifetime.code, lifetime.detail);
  }
  // Spent records go first, so the cap counts only invites that can still matter.
  const kept = withoutSpentInvites(state, context.now).state;
  if (kept.invites[cap.invite_id] || kept.node_invites[cap.invite_id]) {
    return refuse(state, "invite_used", "invite id already registered");
  }
  if (Object.keys(kept.invites).length + Object.keys(kept.node_invites).length >= MAX_INVITES) {
    return refuse(
      state,
      "limit_reached",
      `a claw keeps at most ${MAX_INVITES} invites; wait for one to expire`,
    );
  }
  const createdBy: OwnerApprover =
    verified.authority.kind === "root" ? "root" : await fingerprint(parsed.statement.signer);
  return applied({
    ...kept,
    invites: {
      ...kept.invites,
      [cap.invite_id]: {
        cap,
        proof_key: proofKeyHex(proofKey),
        status: "open",
        pending: null,
        created_by: createdBy,
      },
    },
  });
}

/**
 * Records a redemption request (usually from the mailbox) as **pending**. It reserves
 * the invite so it cannot be redeemed twice, admits nothing, and prompts the owners.
 */
export async function submitRedemption(
  state: AuthorityState,
  input: unknown,
  identity: AssertedIdentity,
  now: UnixSeconds,
): Promise<AuthorityResult> {
  const parsed = parseStatement(input, "InviteRedemption");
  if (!parsed.ok) {
    return refuse(state, parsed.code, parsed.detail);
  }
  const invite = state.invites[parsed.statement.body.invite_id];
  if (!invite) {
    return refuse(state, "invite_unknown", "no such invite");
  }
  const body = parsed.statement.body;
  if (invite.status !== "open") {
    const member = ownMember(state.members, identity.account_id);
    const keysMatch =
      invite.approved?.device_pub === body.device_pub && invite.approved.peer_key === body.peer_key;
    if (
      invite.status !== "consumed" ||
      invite.approved?.account_id !== body.account_id ||
      identity.account_id !== body.account_id ||
      !keysMatch ||
      !member?.peer_keys.includes(body.peer_key)
    ) {
      return refuse(
        state,
        "invite_used",
        `invite already redeemed: invite_id=${body.invite_id} already_member=${Boolean(member)} keys_match=${keysMatch}`,
      );
    }
  }
  const verified = await verifyInviteRedemption(
    parsed.statement,
    invite.cap,
    hexToBytes(invite.proof_key),
    identity,
    now,
  );
  if (!verified.ok) {
    return refuse(state, verified.code, verified.detail);
  }
  if (invite.status === "consumed") {
    return applied(state, []);
  }
  const record = {
    ...invite,
    status: "pending" as const,
    pending: {
      account_id: body.account_id,
      device_pub: body.device_pub,
      label: body.label,
      peer_key: body.peer_key,
      requested_at: now,
    },
  };
  return {
    ok: true,
    status: "pending",
    state: { ...state, invites: { ...state.invites, [body.invite_id]: record } },
    events: [{ type: "notify_owners", event: "redemption_pending", ref: body.invite_id }],
  };
}
