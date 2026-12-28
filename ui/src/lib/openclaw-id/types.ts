import type {
  MemberDeviceApprover,
  MemberRole,
  SignedStatement,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { UnknownCommands } from "../../../../src/shared/openclaw-id-reset.ts";
import type { OpenClawIdLinkPreparation } from "./link.ts";

export type OpenClawIdPublication =
  | { state: "published"; ownerAccountId: string | null; snapshotSeq: number }
  | { state: "needs_enrollment_code" }
  | { state: "failed"; code: string; message: string; retryable?: boolean; retryAt?: number };

export type OpenClawIdStatusResult = {
  protocol?: { active: "v1" | "v2" | null; offered: "v1" | "v2" };
  pendingSetup?: { hostname: string; bindingDigest: string } | null;
  upgrade?: {
    state:
      | "available"
      | "unavailable"
      | "preparing"
      | "confirmed"
      | "switching"
      | "retiring"
      | "failed";
    hostname: string;
    members?: { accountId: string; label: string; role: string | null }[];
    impact: {
      ownerDevices: number;
      members: number;
      nodes: number;
      pendingInvites: number;
      automations: number | null;
    };
    reason?: string;
  } | null;
  setupProblem?: string;
  unknownCommands?: UnknownCommands;
  status: {
    state: "off" | "unconfigured" | "on" | "keys_refused" | "failed" | "standby";
    missing?: string[];
    tunnel?: {
      state: string;
      relayOnline?: boolean;
      relayDenied?: string | null;
      retryInMs?: number;
    };
    key?: "endpoint" | "gateway";
    hostname?: string;
    reason?:
      | "keys_missing"
      | "key_mismatch"
      | "held_elsewhere"
      | "stale"
      | "unreachable"
      | "checking";
  };
  link: {
    version?: 2;
    accountUnlinkUrl?: string;
    linked: boolean;
    clawId?: string;
    hostname?: string;
    rootPub?: string;
  };
  channel: "local_operator" | "tunnel" | null;
  remoteAccessSetup: "local" | "personal_admin" | null;
  publication?: OpenClawIdPublication;
  accountSignIn: "popup" | "device" | null;
  owner?: boolean;
  ownerDeviceCount?: number;
  connection?: OpenClawIdConnection;
  services: {
    issuerUrl: string | null;
    discoveryUrl: string | null;
    loaderDomain: string | null;
    clientId?: string | null;
  };
};

type OpenClawIdConnection =
  | { kind: "local"; accountEmail?: string | null; accountName?: string | null }
  | { kind: "none" }
  | {
      kind: "owner";
      deviceLabel: string | null;
      ownerAccountId: string | null;
      accountEmail?: string | null;
      accountName?: string | null;
    }
  | {
      kind: "member";
      role: MemberRole;
      accountId: string;
      email: string | null;
      displayName: string | null;
      invitedBy?: { name: string | null; email: string | null } | null;
    };

export type OpenClawIdPeopleLink = OpenClawIdStatusResult["link"] & {
  seq?: number;
  members?: Array<{
    accountId: string;
    displayName: string | null;
    email: string | null;
    devices?: Array<{ peerKey: string; approvedBy: MemberDeviceApprover | null }>;
  }>;
  recoveryUses?: OpenClawIdRecoveryUse[];
  ownerDevices?: OpenClawIdOwnerDevice[];
  publication?: OpenClawIdPublication;
  invites?: OpenClawIdPendingInvite<{
    reported: { email: string | null; displayName: string | null };
  }>[];
  nodeInvites?: OpenClawIdPendingInvite[];
  browserRequests?: {
    requestId: string;
    accountId: string;
    displayName: string | null;
    email: string | null;
    label: string;
    location: string | null;
    requestedAt: number;
    expiresAt: number;
  }[];
};

export type OpenClawIdRecoveryUse = {
  seq: number;
  accountId: string;
  memberName: string;
  deviceLabel: string;
  peerKey: string;
  peerFp: string;
  usedAt: number;
};

type OpenClawIdPendingInvite<Pending = unknown> = {
  inviteId: string;
  label: string;
  status: "open" | "pending" | "approved" | "denied" | "expired";
  pending?: Pending & { requestedAt: number; decideBy: number };
};

export type OpenClawIdOwnerDevice = {
  devicePub: string;
  deviceFp: string;
  label: string;
  peerKeys: string[];
  approvedBy: string;
  nodePeerKey?: string;
  lastSeen: number;
  cert: SignedStatement<"OwnerDeviceCert">;
};

export type OpenClawIdSignedIn = {
  sub: string;
  email: string | null;
  emailVerified?: boolean;
  name: string | null;
  exp: number;
  idToken: string;
};

export type { OpenClawIdLinkPreparation };
