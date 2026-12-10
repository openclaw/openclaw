// Signature and authority verification for signed statements.
import {
  formatEd25519PublicKey,
  rawPublicKey,
  type Ed25519PublicKey,
  type IrohEndpointKey,
} from "../keys.js";
import { hasValidSignature } from "./envelope.js";
import type {
  OwnerCapability,
  ServerBindingBody,
  SignedStatement,
  StatementType,
  UnixSeconds,
} from "./types.js";

/** The pinned owner root a verifier trusts: R's public key, fixed for the claw's lifetime. */
export type TrustAnchor = { root_pub: Ed25519PublicKey };

/**
 * The claw's current owner devices, as only its Gateway knows them: the capabilities of
 * `devicePub` while it is an active owner device there, otherwise undefined.
 */
export type OwnerDeviceLookup = (devicePub: Ed25519PublicKey) => OwnerCapability[] | undefined;

/** A listed member's account and peer key, looked up by its signing key D. */
export type MemberDeviceLookup = (
  devicePub: Ed25519PublicKey,
) =>
  | (
      | { account_id: string; peer_key: IrohEndpointKey; recovery_only?: false }
      | { account_id: string; recovery_only: true }
    )
  | undefined;

/** Verifier inputs that are not part of the statement. */
export type VerifyOptions = {
  /** Current time, unix seconds. */
  now: UnixSeconds;
  /** The claw's current owner devices. Without it, only R's signatures verify. */
  owners?: OwnerDeviceLookup;
  members?: MemberDeviceLookup;
  /** Tolerated clock skew for `issued_at` in seconds. Default 300. */
  clockSkew?: number;
};

/** Who authorized a verified statement. Root supremacy: `root` overrides any `owner_device`. */
export type Authority =
  | { kind: "root" }
  | { kind: "owner_device"; device_pub: Ed25519PublicKey; caps: OwnerCapability[] }
  | {
      kind: "member_device";
      account_id: string;
      device_pub: Ed25519PublicKey;
      peer_key: IrohEndpointKey;
    }
  | { kind: "member_recovery_kit"; account_id: string; device_pub: Ed25519PublicKey }
  | { kind: "gateway" }
  | { kind: "self" };

/** Stable verification failure codes. Callers match codes, never detail text. */
export type VerifyErrorCode =
  | "malformed"
  /** A well-formed envelope or descriptor version this build does not implement: update required. */
  | "unsupported_version"
  | "bad_signature"
  | "wrong_signer"
  | "not_an_owner"
  | "missing_capability"
  | "caps_escalation"
  | "not_yet_valid"
  | "root_mismatch"
  /**
   * The pinned root was replaced by an owner reset that the claw's K_gw vouched for. Not an
   * attack: the client dials nothing, keeps no pin and asks the user to set the browser up again.
   */
  | "owner_reset"
  /** A root reset whose new binding does not keep K_srv, K_gw and the reset's binding_seq. */
  | "reset_mismatch"
  | "wrong_claw"
  | "host_mismatch"
  | "rollback"
  | "bad_proof"
  | "expired"
  | "audience_mismatch";

/** A verification failure. */
export type VerifyFailure = { ok: false; code: VerifyErrorCode; detail: string };

/** Result of verifying a statement. */
export type VerifyResult<T extends StatementType> =
  | { ok: true; statement: SignedStatement<T>; authority: Authority }
  | VerifyFailure;

/** Builds a failure result. */
export function failure(code: VerifyErrorCode, detail: string): VerifyFailure {
  return { ok: false, code, detail };
}

/** Statement types whose signer is R or an owner device. */
export type OwnerSignedType =
  | "OwnerDeviceCert"
  | "ServerBinding"
  | "InviteCap"
  | "NodeInviteCap"
  | "MembershipChange"
  | "Revocation";

// Capability an owner device needs to sign each statement type (R needs none). A
// ServerBinding is R's alone: clients that pin only fp(R) must be able to check it.
const REQUIRED_CAPABILITY: Record<
  Exclude<OwnerSignedType, "ServerBinding">,
  OwnerCapability | null
> = {
  OwnerDeviceCert: "approve_device",
  InviteCap: "invite",
  NodeInviteCap: "invite",
  MembershipChange: "manage_members",
  Revocation: null,
};

/** Authority selection after the owning envelope verifier has checked every signature. */
export function authorizeOwnerSigningKey(
  input: {
    signer: Ed25519PublicKey;
    type: OwnerSignedType;
    membershipOp?: string;
    grantedCaps?: OwnerCapability[];
  },
  anchor: TrustAnchor,
  options: VerifyOptions,
): { ok: true; authority: Authority } | VerifyFailure {
  if (input.signer === anchor.root_pub) {
    return { ok: true, authority: { kind: "root" } };
  }
  if (input.type === "ServerBinding") {
    return failure("wrong_signer", "a server binding must be signed by R");
  }
  const caps = options.owners?.(input.signer);
  if (!caps) {
    if (input.type === "MembershipChange") {
      const op = input.membershipOp;
      const member = options.members?.(input.signer);
      if (member?.recovery_only && op === "add_member_device") {
        return {
          ok: true,
          authority: {
            kind: "member_recovery_kit",
            account_id: member.account_id,
            device_pub: input.signer,
          },
        };
      }
      if (
        member &&
        !member.recovery_only &&
        (op === "add_member_device" || op === "revoke_device" || op === "set_member_recovery_kit")
      ) {
        return {
          ok: true,
          authority: { kind: "member_device", device_pub: input.signer, ...member },
        };
      }
    }
    return failure("not_an_owner", "signer is neither R nor a current owner device of this claw");
  }
  const needed =
    input.type === "MembershipChange" && input.membershipOp === "add_owner_device"
      ? "approve_device"
      : REQUIRED_CAPABILITY[input.type];
  if (needed !== null && !caps.includes(needed)) {
    return failure("missing_capability", `signer lacks ${needed}`);
  }
  if (input.type === "OwnerDeviceCert" && !input.grantedCaps?.every((cap) => caps.includes(cap))) {
    return failure("caps_escalation", "certificate grants capabilities its signer does not hold");
  }
  return {
    ok: true,
    authority: { kind: "owner_device", device_pub: input.signer, caps: [...caps] },
  };
}

/** Verifies the v1 signature, then uses the one owner-key authority decision. */
export async function verifyOwnerStatement<T extends OwnerSignedType>(
  statement: SignedStatement<T>,
  anchor: TrustAnchor,
  options: VerifyOptions,
): Promise<VerifyResult<T>> {
  if (!(await hasValidSignature(statement))) {
    return failure("bad_signature", "envelope signature does not verify");
  }
  const input: Parameters<typeof authorizeOwnerSigningKey>[0] = {
    signer: statement.signer,
    type: statement.type,
  };
  if (statement.type === "MembershipChange") {
    // SAFETY: the signed statement type selects the validated MembershipChange body.
    const membership = statement as SignedStatement<"MembershipChange">;
    input.membershipOp = membership.body.target.op;
  }
  if (statement.type === "OwnerDeviceCert") {
    // SAFETY: the signed statement type selects the validated OwnerDeviceCert body.
    const certificate = statement as SignedStatement<"OwnerDeviceCert">;
    input.grantedCaps = certificate.body.caps;
  }
  const result = authorizeOwnerSigningKey(input, anchor, options);
  return result.ok ? { ...result, statement } : result;
}

/** Verifies a Gateway-signed membership snapshot against the claw's verified ServerBinding (K_gw). */
export async function verifyMembershipSnapshot(
  statement: SignedStatement<"MembershipSnapshot">,
  binding: ServerBindingBody,
): Promise<VerifyResult<"MembershipSnapshot">> {
  if (statement.signer !== binding.k_gw) {
    return failure("wrong_signer", "snapshot is not signed by the binding's K_gw");
  }
  if (!(await hasValidSignature(statement))) {
    return failure("bad_signature", "envelope signature does not verify");
  }
  if (statement.body.claw_id !== binding.claw_id) {
    return failure("wrong_claw", "snapshot is for another claw");
  }
  return { ok: true, statement, authority: { kind: "gateway" } };
}

/**
 * Verifies a RootReset's signature against a verified ServerBinding: signed by that binding's
 * K_gw, for the same claw. `verifyRootReset` (reset.ts) checks the rest of the succession.
 */
export async function verifyRootResetSignature(
  statement: SignedStatement<"RootReset">,
  binding: ServerBindingBody,
): Promise<VerifyResult<"RootReset">> {
  if (statement.signer !== binding.k_gw) {
    return failure("wrong_signer", "root reset is not signed by the binding's K_gw");
  }
  if (!(await hasValidSignature(statement))) {
    return failure("bad_signature", "envelope signature does not verify");
  }
  if (statement.body.claw_id !== binding.claw_id) {
    return failure("wrong_claw", "root reset is for another claw");
  }
  return { ok: true, statement, authority: { kind: "gateway" } };
}

/** Verifies that an InviteRedemption is self-signed by the device key it names. The proof is checked in invites.ts. */
export async function verifyInviteRedemptionSignature(
  statement: SignedStatement<"InviteRedemption">,
): Promise<VerifyResult<"InviteRedemption">> {
  if (statement.signer !== statement.body.device_pub) {
    return failure("wrong_signer", "redemption must be signed by its own device key");
  }
  if (!(await hasValidSignature(statement))) {
    return failure("bad_signature", "envelope signature does not verify");
  }
  return { ok: true, statement, authority: { kind: "self" } };
}

/** A node redemption proves possession of the exact W it asks to admit. */
export async function verifyNodeRedemptionSignature(
  statement: SignedStatement<"NodeRedemption">,
): Promise<VerifyResult<"NodeRedemption">> {
  if (statement.signer !== formatEd25519PublicKey(rawPublicKey(statement.body.peer_key))) {
    return failure("wrong_signer", "node redemption must be signed by its own peer key");
  }
  if (!(await hasValidSignature(statement))) {
    return failure("bad_signature", "envelope signature does not verify");
  }
  return { ok: true, statement, authority: { kind: "self" } };
}
