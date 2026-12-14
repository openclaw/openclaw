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
  type SignedStatement,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { signAsOwner, signMembershipChange } from "./owner-signing.ts";
import { isUnconfirmedInviteError, peopleErrorCode } from "./people-error.ts";
import type { Invite, InvitePublication, Link, RemovalSummary } from "./types.ts";

type Request = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

export type CreatedInvite = {
  email: string;
  url: string;
  expiresAt: number;
  profileId?: string;
  publication: InvitePublication;
  registration: Readonly<{
    gatewayUrl: string;
    clawId: string;
    rootPub: string;
    hostname: string;
    inviteId: string;
    secretHash: string;
    confirmedAdmin?: boolean;
    request?: Readonly<{
      action: "register_invite";
      cap: SignedStatement<"InviteCap">;
      proofKey: string;
      existingProfileId?: string;
      placeholder?: true;
    }>;
  }>;
};

export function matchesInviteTarget(
  invite: CreatedInvite,
  link: Link,
  gatewayUrl: string,
): boolean {
  const target = invite.registration;
  return (
    link.linked &&
    target.gatewayUrl === gatewayUrl &&
    target.clawId === link.clawId &&
    target.rootPub === link.rootPub &&
    target.hostname === link.hostname
  );
}

export async function createInvite(
  request: Request,
  link: Link,
  email: string,
  role: MemberRole,
  confirmedAdmin: boolean,
  profile?: { existingProfileId: string } | { placeholder: true },
  gatewayUrl?: string,
): Promise<CreatedInvite> {
  requireDefinedRole(link, role, confirmedAdmin);
  const now = Math.floor(Date.now() / 1000);
  const { invite_id, secret } = generateInviteSecret();
  const proofKey = await deriveInviteProofKey(secret);
  const secretHash = await inviteSecretHash(proofKey);
  const cap = await signAsOwner(link, "InviteCap", {
    claw_id: link.clawId ?? "",
    invite_id,
    role,
    audience: { kind: "email", value: email },
    label: email,
    created_at: now,
    expires_at: now + PENDING_REDEMPTION_TTL_SECONDS,
    single_use: true,
    secret_hash: secretHash,
  });
  // SAFETY: the Gateway reports rootPub as a formatted ed25519 key; fingerprint rejects anything else.
  const rootFp = await fingerprint(link.rootPub as PublicKeyText);
  const registration = Object.freeze({
    action: "register_invite" as const,
    cap,
    proofKey: bytesToBase64url(proofKey),
    ...profile,
  });
  const invite: CreatedInvite = {
    email,
    url: buildInviteLink(link.hostname ?? "", { invite_id, secret, root_fp: rootFp }),
    expiresAt: now + PENDING_REDEMPTION_TTL_SECONDS,
    publication: "ready",
    registration: Object.freeze({
      gatewayUrl: gatewayUrl ?? "",
      clawId: link.clawId ?? "",
      rootPub: link.rootPub ?? "",
      hostname: link.hostname ?? "",
      inviteId: invite_id,
      secretHash,
      confirmedAdmin,
      request: registration,
    }),
  };
  return await submitPreparedInvite(request, invite, registration);
}

async function submitPreparedInvite(
  request: Request,
  invite: CreatedInvite,
  registration: NonNullable<CreatedInvite["registration"]["request"]>,
): Promise<CreatedInvite> {
  try {
    const registered = await request<{ profileId?: string } | undefined>(
      "openclawId.authority",
      registration,
    );
    return {
      ...invite,
      publication: "ready",
      ...(registered?.profileId ? { profileId: registered.profileId } : {}),
    };
  } catch (error) {
    if (!invite.registration.gatewayUrl) {
      throw error;
    }
    const code = peopleErrorCode(error);
    if (code === "invite_publication_pending") {
      return { ...invite, publication: "pending" };
    }
    if (isUnconfirmedInviteError(code)) {
      return { ...invite, publication: "unconfirmed" };
    }
    throw error;
  }
}

export async function retryInvitePublication(
  request: Request,
  link: Link,
  gatewayUrl: string,
  invite: CreatedInvite,
  canReplay?: () => boolean,
): Promise<CreatedInvite> {
  if (!matchesInviteTarget(invite, link, gatewayUrl)) {
    throw Object.assign(new Error("The invitation target changed."), { code: "target_mismatch" });
  }
  const { clawId, inviteId, secretHash } = invite.registration;
  const result = await request<{ status: "ready" | "pending" | "missing"; profileId?: string }>(
    "openclawId.authority",
    { action: "retry_invite_publication", clawId, inviteId, secretHash },
  );
  if (result.status === "missing") {
    if (invite.publication === "unconfirmed" && invite.registration.request) {
      if (canReplay && !canReplay()) {
        return invite;
      }
      requireDefinedRole(
        link,
        invite.registration.request.cap.body.role,
        invite.registration.confirmedAdmin === true,
      );
      return await submitPreparedInvite(request, invite, invite.registration.request);
    }
    throw Object.assign(new Error("The saved invitation is no longer available."), {
      code: "invite_unknown",
    });
  }
  return {
    ...invite,
    publication: result.status,
    ...(result.profileId ? { profileId: result.profileId } : {}),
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
