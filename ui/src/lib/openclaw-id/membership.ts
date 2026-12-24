import type {
  IrohEndpointKey,
  JoinRequest,
  NodeDescription,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { AccessRequest } from "../../pages/access/access-host.ts";
import type {
  ExistingProfile,
  MemberRecoveryUse,
  MemberRemovalImpact,
  Role,
} from "../../pages/access/types.ts";
import { signedMembership } from "./signed-membership.ts";

export type MembershipInvite = {
  inviteId: string;
  kind: "member" | "node";
  label: string;
  role?: string;
  profileId?: string;
  parentPeerKey?: string;
  expiresAtMs: number;
  pending?: { code: string; request: JoinRequest; requestedAtMs?: number };
};

export type MembershipDevice = {
  peerKey: string;
  label: string;
  enrolledAtMs: number;
  approvedByPeerKey?: string;
  approval?: "kit" | "owner";
  removable?: boolean;
  lastSeenAt?: number | null;
  connections?: number;
  runs?: { runId: string; sessionKey: string }[];
};

export type Membership = {
  revision: number;
  digest: string;
  hostname: string;
  clawId: string;
  generation: string;
  rootPin: string;
  bindingDigest: string;
  role: "member" | "owner";
  accountId: string;
  currentPeerKey?: string;
  ownerDevices?: MembershipDevice[];
  roles?: Role[];
  existingProfiles?: ExistingProfile[];
  recoveryUses?: MemberRecoveryUse[];
  members: {
    accountId: string;
    role: string;
    grantId: string;
    email?: string | null;
    displayName?: string | null;
    hasKit: boolean;
    approvedAt?: number | null;
    removal?: MemberRemovalImpact;
    devices: MembershipDevice[];
  }[];
  nodes: {
    peerKey: IrohEndpointKey;
    nodeId: string;
    description: NodeDescription;
    parentPeerKey?: string;
  }[];
  invites: MembershipInvite[];
};

type Change =
  | {
      action: "inviteMember";
      role: string;
      audience: { kind: "email" | "account_id"; value: string };
      expiresAtMs: number;
      profileId?: string;
      placeholder?: true;
    }
  | { action: "inviteNode"; label: string; expiresAtMs: number }
  | { action: "approve"; inviteId: string; code: string }
  | { action: "deny" | "revokeInvite"; inviteId: string }
  | { action: "removeMember"; accountId: string }
  | { action: "clearMemberKit"; accountId: string }
  | { action: "setRole"; accountId: string; role: string }
  | { action: "removeDevice" | "removeNode"; peerKey: string }
  | { action: "setRecoveryKey"; recoveryKey: string | null };

export type MembershipMutation = Exclude<Change, { action: "inviteMember" | "inviteNode" }>;

type Created = {
  url: string;
  inviteId: string;
  profileId?: string;
  version?: string;
  discoveryUrl?: string | null;
};

export function joinRequestSearch({ kind, inviteId }: Pick<MembershipInvite, "kind" | "inviteId">) {
  return `?${new URLSearchParams({ request: `${kind}:${inviteId}` })}`;
}

export function usesMembership(link: { linked: boolean; clawId?: string; rootPub?: string }) {
  return Boolean(link.linked && link.clawId && !link.rootPub);
}

export async function readMembership(
  request: AccessRequest,
  link: { clawId?: string },
  accountId?: string,
) {
  const inventory = await request<Membership>("openclawId.membership", { action: "list" });
  if (
    !inventory.clawId ||
    inventory.clawId !== link.clawId ||
    !inventory.digest ||
    !Number.isSafeInteger(inventory.revision) ||
    (accountId === undefined
      ? inventory.role !== "owner"
      : !accountId || inventory.role !== "member" || inventory.accountId !== accountId)
  ) {
    throw Object.assign(new Error("Membership changed"), { code: "target_mismatch" });
  }
  return inventory;
}

export function changeMembership(
  request: AccessRequest,
  inventory: Membership,
  change: Extract<Change, { action: "inviteMember" | "inviteNode" }>,
): Promise<Created>;
export function changeMembership(
  request: AccessRequest,
  inventory: Membership,
  change: Extract<Change, { action: "removeMember" }>,
): Promise<{ automationsUnconfirmed: number }>;
export function changeMembership(
  request: AccessRequest,
  inventory: Membership,
  change: Exclude<MembershipMutation, { action: "removeMember" }>,
): Promise<true>;
export async function changeMembership(
  request: AccessRequest,
  { revision, digest, invites }: Membership,
  change: Change,
): Promise<Created | true | { automationsUnconfirmed: number }> {
  const invite =
    change.action === "approve" ? invites.find((i) => i.inviteId === change.inviteId) : undefined;
  const result = await signedMembership<Created | { ok: boolean; automationsUnconfirmed?: number }>(
    request,
    "openclawId.membership",
    {
      ...change,
      revision,
      digest,
    },
    invite?.pending ? { request: invite.pending.request, role: invite.role } : undefined,
  );
  if (change.action === "inviteMember" || change.action === "inviteNode") {
    if ("url" in result && result.url && result.inviteId) {
      return result;
    }
  } else if ("ok" in result && result.ok) {
    if (change.action === "removeMember") {
      return { automationsUnconfirmed: result.automationsUnconfirmed ?? 0 };
    }
    return true;
  }
  throw new Error("Membership change not confirmed");
}
