import {
  buildInviteLink,
  bytesToBase64url,
  deriveInviteProofKey,
  fingerprint,
  generateInviteSecret,
  inviteSecretHash,
  isMemberRole,
  PENDING_REDEMPTION_TTL_SECONDS,
  type IrohEndpointKey,
  type MemberRole,
  type PublicKeyText,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { changeMembership, type Membership } from "../../lib/openclaw-id/membership.ts";
import { signAsOwner, signMembershipChange } from "./owner-signing.ts";
import type { Invite, Link, RemovalSummary } from "./types.ts";

type Request = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

export type CreatedInvite = {
  inviteId: string;
  email: string;
  url: string;
  expiresAt: number;
  profileId?: string;
};

export async function createMembershipInvite(
  request: Request,
  inventory: Membership,
  email: string,
  role: MemberRole,
  confirmedAdmin: boolean,
  profile?: { profileId: string } | { placeholder: true },
): Promise<CreatedInvite> {
  requireDefinedRole({ linked: true, roles: inventory.roles }, role, confirmedAdmin);
  const expiresAtMs = Date.now() + PENDING_REDEMPTION_TTL_SECONDS * 1000;
  const result = await changeMembership(request, inventory, {
    action: "inviteMember",
    audience: { kind: "email", value: email },
    role,
    expiresAtMs,
    ...profile,
  });
  return { ...result, email, expiresAt: expiresAtMs / 1000 };
}

export async function createInvite(
  request: Request,
  link: Link,
  email: string,
  role: MemberRole,
  confirmedAdmin: boolean,
  profile?: { existingProfileId: string } | { placeholder: true },
): Promise<CreatedInvite> {
  requireDefinedRole(link, role, confirmedAdmin);
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + PENDING_REDEMPTION_TTL_SECONDS;
  const { invite_id, secret } = generateInviteSecret();
  const proofKey = await deriveInviteProofKey(secret);
  const cap = await signAsOwner(link, "InviteCap", {
    claw_id: link.clawId ?? "",
    invite_id,
    role,
    audience: { kind: "email", value: email },
    label: email,
    created_at: now,
    expires_at: expiresAt,
    single_use: true,
    secret_hash: await inviteSecretHash(proofKey),
  });
  const registered = await request<{ profileId?: string; token?: string }>("openclawId.authority", {
    action: "register_invite",
    returning: "invite_token",
    cap,
    proofKey: bytesToBase64url(proofKey),
    ...profile,
  });
  if (!registered?.token) {
    throw Object.assign(new Error("Invitation sign-in is unavailable."), {
      code: "invite_signin_unavailable",
    });
  }
  // SAFETY: the Gateway reports rootPub as a formatted ed25519 key; fingerprint rejects anything else.
  const rootFp = await fingerprint(link.rootPub as PublicKeyText);
  const url = buildInviteLink(link.hostname ?? "", { invite_id, secret, root_fp: rootFp });
  return {
    inviteId: invite_id,
    email,
    url: `${url}&invite_token=${encodeURIComponent(registered.token)}`,
    expiresAt,
    ...(registered.profileId ? { profileId: registered.profileId } : {}),
  };
}

export async function decideInvite(
  request: Request,
  link: Link,
  invite: Invite,
  approve: boolean,
): Promise<void> {
  const pending = invite.pending;
  if (!pending) {
    return;
  }
  const statement = await signMembershipChange(
    link,
    approve
      ? {
          op: "add",
          account_id: pending.accountId,
          role: invite.role,
          // SAFETY: the Gateway admits a pending redemption only with a formatted iroh key, and re-verifies the change.
          peer_keys: [pending.peerKey as IrohEndpointKey],
          invite_id: invite.inviteId,
        }
      : { op: "deny_invite", invite_id: invite.inviteId },
  );
  await request("openclawId.authority", { action: "submit", statement });
}

export async function removeMember(
  request: Request,
  link: Link,
  accountId: string,
): Promise<RemovalSummary | null> {
  const statement = await signMembershipChange(link, { op: "remove", account_id: accountId });
  const result = await request<{ removal?: RemovalSummary | null }>("openclawId.authority", {
    action: "submit",
    statement,
  });
  return result?.removal ?? null;
}

export class RoleClassificationChangedError extends Error {
  readonly code = "role_changed";
  constructor() {
    super("This role's administrator access changed. Review the current role before continuing.");
  }
}

function requireDefinedRole(link: Link, role: MemberRole, confirmedAdmin: boolean): void {
  if (!isMemberRole(role)) {
    throw Object.assign(new Error("This configured role name cannot be used for a member."), {
      code: "role_invalid",
    });
  }
  const selected = link.roles?.find((entry) => entry.defined && entry.name === role);
  if (!selected?.defined) {
    throw Object.assign(
      new Error(`The role ${role} is not defined on this claw. Choose another role.`),
      { code: "role_undefined" },
    );
  }
  if (selected.admin !== confirmedAdmin) {
    throw new RoleClassificationChangedError();
  }
}
