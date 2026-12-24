import type {
  IrohEndpointKey,
  KeyFingerprint,
  MemberDeviceApprover,
  MemberRole,
  NodeDescription,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";

export type OwnerDevice = {
  devicePub: string;
  label: string;
  peerKeys: string[];
  cert: unknown;
  deviceFp?: string;
};

type MemberRun = { runId: string; sessionKey: string };

export type MemberDevice = {
  peerKey: string;
  deviceFp: KeyFingerprint | null;
  enrolledAtMs?: number;
  approvedByPeerKey?: string;
  approval?: "kit" | "owner";
  removable?: boolean;
  current?: boolean;
  label: string;
  approvedBy: MemberDeviceApprover | null;
  lastSeen: number | null;
  connections: number;
  lastSeenAt: number | null;
  runs: MemberRun[];
};

export type Member = {
  accountId: string;
  role: string;
  roleDefined?: boolean;
  recoveryKit?: boolean;
  peerKeys: string[];
  email?: string | null;
  displayName?: string | null;
  approvedAt?: number | null;
  devices?: MemberDevice[];
  removal?: MemberRemovalImpact;
};

export type MemberRemovalImpact = { automations: number | null; keepsAccess: boolean };

export type RemovalSummary = {
  devices: number;
  connectionsClosed: number;
  runsCancelled: number;
  automationsUnconfirmed?: number;
};

export type ExistingProfile = { id: string; displayName: string | null };

export type MemberRecoveryUse = {
  seq: number;
  accountId: string;
  memberName: string;
  deviceLabel: string;
  peerKey: string;
  peerFp: string;
  usedAt: number;
};

export type Invite = {
  inviteId: string;
  label: string;
  role: MemberRole;
  audience: { kind: "account_id" | "email"; value: string };
  createdAt: number;
  expiresAt: number;
  status: "open" | "pending" | "approved" | "denied" | "expired";
  existingProfile?: ExistingProfile & { fallbackReason?: string };
  pending?: {
    accountId: string;
    devicePub: string;
    peerKey: string;
    requestedAt: number;
    decideBy: number;
    reported: { email: string | null; displayName: string | null; locationHint: string | null };
    device?: { label: string; platform: string };
  };
};

type RoleSandboxReadiness =
  | { ready: true }
  | { ready: null; backend: string }
  | { ready: false; reason: "engine_unavailable"; backend: string }
  | {
      ready: false;
      reason: "image_missing";
      backend: string;
      image: string;
      doctorBuilds: boolean;
    };

export type GuestCodeModeAgent =
  | { agentId: string; reason: "node_executor"; quickjsUnavailable?: string }
  | { agentId: string; reason: "quickjs_unavailable"; detail: string };

type RoleCodeModeReadiness = { ready: true } | { ready: false; agents: GuestCodeModeAgent[] };

export type Role = { name: string; requiresSandbox: boolean } & (
  | { defined: false }
  | {
      defined: true;
      sessions: "none" | "invited" | "view" | "suggest" | "write";
      maxInvitedAccess?: "read" | "suggest" | "send";
      invitedPermission?: "read-only" | "guarded" | "workspace" | "full";
      admin: boolean;
      sandbox?: RoleSandboxReadiness;
      codeMode?: RoleCodeModeReadiness;
    }
);

export type Link = {
  linked: boolean;
  clawId?: string;
  hostname?: string;
  rootPub?: string;
  seq?: number;
  ownerDevices?: OwnerDevice[];
  members?: Member[];
  roles?: Role[];
  recoveryUses?: MemberRecoveryUse[];
  invites?: Invite[];
  existingProfiles?: ExistingProfile[];
  nodes?: NodeRecord[];
  nodeInvites?: NodeInvite[];
  publication?:
    | { state: "published"; ownerAccountId: string | null; snapshotSeq: number }
    | { state: "needs_enrollment_code" }
    | { state: "failed"; code: string; message: string };
};

export type StatusResult = {
  status: {
    state: "off" | "unconfigured" | "on" | "failed";
    tunnel?: { state: string; relayUrl?: string };
  };
  link: Link;
  channel: "local_operator" | "tunnel" | null;
  owner?: boolean;
  connection?:
    | { kind: "member"; role: MemberRole; accountId?: string }
    | { kind: "owner" | "local" | "none" };
};

export type NodeRecord = {
  peerKey: IrohEndpointKey;
  label: string;
  description: NodeDescription;
  addedBy?: string;
  lastSeen?: number;
  inviteId?: string;
  ownerDevice?: string;
  parentPeerKey?: string;
};
export type NodeInvite = {
  parentPeerKey?: string;
  inviteId: string;
  label: string;
  createdAt?: number;
  expiresAt: number;
  status: "open" | "pending" | "approved" | "denied" | "expired";
  pending?: {
    peerKey: IrohEndpointKey;
    requestedAt: number;
    decideBy: number;
    description: NodeDescription;
    verificationCode: string;
  };
};
