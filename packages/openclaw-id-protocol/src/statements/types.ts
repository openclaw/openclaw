import type { Ed25519PublicKey, IrohEndpointKey, KeyFingerprint } from "../keys.js";
import type { StatementVersion } from "../version.js";

export const STATEMENT_TYPES = [
  "OwnerDeviceCert",
  "ServerBinding",
  "InviteCap",
  "MembershipChange",
  "Revocation",
  "MembershipSnapshot",
  "InviteRedemption",
  "RootReset",
  "NodeInviteCap",
  "NodeRedemption",
  "ClawUnlink",
] as const;

/** One of {@link STATEMENT_TYPES}. */
export type StatementType = (typeof STATEMENT_TYPES)[number];

export type UnixSeconds = number;

export const ROOT_EPOCH = 1;

export const OWNER_CAPABILITIES = ["approve_device", "bind", "invite", "manage_members"] as const;
/** One of {@link OWNER_CAPABILITIES}. */
export type OwnerCapability = (typeof OWNER_CAPABILITIES)[number];

export type MemberRole = string;

export const MAX_OWNER_DEVICES = 20;
export const MAX_OWNER_DEVICE_PEER_KEYS = 10;
export const MAX_MEMBERS = 256;
export const MAX_MEMBER_PEER_KEYS = 10;
export const MAX_INVITES = 100;
export const MAX_NODES = 256;

export type OwnerDeviceCertBody = {
  device_pub: Ed25519PublicKey;
  peer_keys: IrohEndpointKey[];
  label: string;
  scope: "owner";
  caps: OwnerCapability[];
  issued_at: UnixSeconds;
  expires_at: UnixSeconds | null;
  /** Always {@link ROOT_EPOCH}; anything else is malformed. */
  root_epoch: number;
};

export type ServerBindingBody = {
  claw_id: string;
  hostname: string;
  k_srv: IrohEndpointKey;
  k_gw: Ed25519PublicKey;
  binding_seq: number;
  /** Always {@link ROOT_EPOCH}; anything else is malformed. */
  root_epoch: number;
  issued_at: UnixSeconds;
};

export type InviteAudience =
  | { kind: "account_id"; value: string }
  | { kind: "email"; value: string };

export type InviteCapBody = {
  claw_id: string;
  invite_id: string;
  role: MemberRole;
  audience: InviteAudience;
  label: string;
  created_at: UnixSeconds;
  expires_at: UnixSeconds;
  single_use: boolean;
  secret_hash: string;
};

export const MEMBERSHIP_OPS = [
  "add",
  "remove",
  "set_role",
  "revoke_device",
  "add_owner_device",
  "add_member_device",
  "set_member_recovery_kit",
  "deny_invite",
  "add_node",
  "remove_node",
] as const;
/** One of {@link MEMBERSHIP_OPS}. */
export type MembershipOp = (typeof MEMBERSHIP_OPS)[number];

export type MembershipTarget =
  | {
      op: "add";
      account_id: string;
      role: MemberRole;
      peer_keys: IrohEndpointKey[];
      invite_id: string | null;
    }
  | {
      op: "add_member_device";
      account_id: string;
      peer_key: IrohEndpointKey;
      device_pub: Ed25519PublicKey;
      label: string;
    }
  | { op: "set_member_recovery_kit"; account_id: string; device_pub: Ed25519PublicKey | null }
  | { op: "add_node"; peer_key: IrohEndpointKey; label: string; invite_id: string }
  | { op: "remove_node"; peer_key: IrohEndpointKey }
  | { op: "remove"; account_id: string }
  | { op: "set_role"; account_id: string; role: MemberRole }
  | { op: "revoke_device"; peer_key: IrohEndpointKey }
  | {
      op: "add_owner_device";
      cert: SignedStatement<"OwnerDeviceCert">;
      node?: OwnerDeviceNode;
    }
  | { op: "deny_invite"; invite_id: string };

export type MembershipChangeBody = {
  claw_id: string;
  seq: number;
  target: MembershipTarget;
  issued_at: UnixSeconds;
};

export const REVOCATION_KINDS = ["owner_device", "peer_key"] as const;
/** One of {@link REVOCATION_KINDS}. */
export type RevocationKind = (typeof REVOCATION_KINDS)[number];

export type RevocationBody = {
  claw_id: string;
  seq: number;
  target_fp: KeyFingerprint;
  target_kind: RevocationKind;
  reason: string;
  /** Always {@link ROOT_EPOCH}; anything else is malformed. */
  root_epoch: number;
  issued_at: UnixSeconds;
};

export type SnapshotOwnerDevice = { device_pub: Ed25519PublicKey; caps: OwnerCapability[] };

export type SnapshotMember = { account_id: string; role: MemberRole; peer_keys: IrohEndpointKey[] };

export type ProtocolVersions = {
  statement: number[];
  descriptor: number[];
};

export type MembershipSnapshotBody = {
  claw_id: string;
  seq: number;
  binding_seq: number;
  owner_devices: SnapshotOwnerDevice[];
  owner_peer_keys: IrohEndpointKey[];
  members: SnapshotMember[];
  protocols: ProtocolVersions;
  node_peer_keys: IrohEndpointKey[];
  issued_at: UnixSeconds;
};

export type InviteRedemptionBody = {
  label: string;
  claw_id: string;
  invite_id: string;
  account_id: string;
  device_pub: Ed25519PublicKey;
  peer_key: IrohEndpointKey;
  proof: string;
  requested_at: UnixSeconds;
};

export type RootResetBody = {
  claw_id: string;
  new_root_pub: Ed25519PublicKey;
  binding_seq: number;
  issued_at: UnixSeconds;
};

export type ClawUnlinkBody = {
  claw_id: string;
  binding_seq: number;
};

export type NodeInviteCapBody = Pick<
  InviteCapBody,
  "claw_id" | "invite_id" | "label" | "created_at" | "expires_at" | "secret_hash"
>;

export const MAX_NODE_DISPLAY_NAME = 128;
export const MAX_NODE_PLATFORM = 64;
export const MAX_NODE_SURFACE_ITEMS = 64;
export const MAX_NODE_SURFACE_NAME = 128;
export type NodeDescription = {
  display_name: string;
  platform: string;
  commands: string[];
  caps: string[];
};

export type OwnerDeviceNode = {
  peer_key: IrohEndpointKey;
  label: string;
  description: NodeDescription;
};

export type NodeRedemptionBody = {
  description: NodeDescription;
  claw_id: string;
  invite_id: string;
  peer_key: IrohEndpointKey;
  proof: string;
  requested_at: UnixSeconds;
};

export type StatementBodies = {
  OwnerDeviceCert: OwnerDeviceCertBody;
  ServerBinding: ServerBindingBody;
  InviteCap: InviteCapBody;
  MembershipChange: MembershipChangeBody;
  Revocation: RevocationBody;
  MembershipSnapshot: MembershipSnapshotBody;
  InviteRedemption: InviteRedemptionBody;
  RootReset: RootResetBody;
  NodeInviteCap: NodeInviteCapBody;
  NodeRedemption: NodeRedemptionBody;
  ClawUnlink: ClawUnlinkBody;
};

export type SignedStatement<T extends StatementType = StatementType> = {
  v: StatementVersion;
  type: T;
  body: StatementBodies[T];
  signer: Ed25519PublicKey;
  alg: "ed25519";
  sig: string;
};
