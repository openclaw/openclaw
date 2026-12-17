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

export type TrustAnchor = { root_pub: Ed25519PublicKey };

export type OwnerDeviceLookup = (devicePub: Ed25519PublicKey) => OwnerCapability[] | undefined;

export type MemberDeviceLookup = (
  devicePub: Ed25519PublicKey,
) =>
  | (
      | { account_id: string; peer_key: IrohEndpointKey; recovery_only?: false }
      | { account_id: string; recovery_only: true }
    )
  | undefined;

export type VerifyOptions = {
  now: UnixSeconds;
  owners?: OwnerDeviceLookup;
  members?: MemberDeviceLookup;
  clockSkew?: number;
};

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

export type VerifyErrorCode =
  | "malformed"
  | "unsupported_version"
  | "bad_signature"
  | "wrong_signer"
  | "not_an_owner"
  | "missing_capability"
  | "caps_escalation"
  | "not_yet_valid"
  | "root_mismatch"
  | "owner_reset"
  | "reset_mismatch"
  | "wrong_claw"
  | "host_mismatch"
  | "rollback"
  | "bad_proof"
  | "expired"
  | "audience_mismatch";

export type VerifyFailure = { ok: false; code: VerifyErrorCode; detail: string };

export type VerifyResult<T extends StatementType> =
  | { ok: true; statement: SignedStatement<T>; authority: Authority }
  | VerifyFailure;

export function failure(code: VerifyErrorCode, detail: string): VerifyFailure {
  return { ok: false, code, detail };
}

export type OwnerSignedType =
  | "OwnerDeviceCert"
  | "ServerBinding"
  | "InviteCap"
  | "NodeInviteCap"
  | "MembershipChange"
  | "Revocation";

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

function requiredCapability(
  statement: SignedStatement<Exclude<OwnerSignedType, "ServerBinding">>,
): OwnerCapability | null {
  if (
    statement.type === "MembershipChange" &&
    // SAFETY: SignedStatement is not a discriminated union; `type` fixes the body.
    (statement as SignedStatement<"MembershipChange">).body.target.op === "add_owner_device"
  ) {
    return "approve_device";
  }
  return REQUIRED_CAPABILITY[statement.type];
}

export async function verifyOwnerStatement<T extends OwnerSignedType>(
  statement: SignedStatement<T>,
  anchor: TrustAnchor,
  options: VerifyOptions,
): Promise<VerifyResult<T>> {
  if (!(await hasValidSignature(statement))) {
    return failure("bad_signature", "envelope signature does not verify");
  }
  if (statement.signer === anchor.root_pub) {
    return { ok: true, statement, authority: { kind: "root" } };
  }
  if (statement.type === "ServerBinding") {
    return failure("wrong_signer", "a server binding must be signed by R");
  }
  const caps = options.owners?.(statement.signer);
  if (!caps) {
    if (statement.type === "MembershipChange") {
      // SAFETY: the statement type fixes its validated body.
      const op = (statement as SignedStatement<"MembershipChange">).body.target.op;
      const member = options.members?.(statement.signer);
      if (member?.recovery_only && op === "add_member_device") {
        return {
          ok: true,
          statement,
          authority: {
            kind: "member_recovery_kit",
            account_id: member.account_id,
            device_pub: statement.signer,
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
          statement,
          authority: { kind: "member_device", device_pub: statement.signer, ...member },
        };
      }
    }
    return failure("not_an_owner", "signer is neither R nor a current owner device of this claw");
  }
  // SAFETY: the ServerBinding member of the union returned above.
  const owned = statement as SignedStatement<Exclude<OwnerSignedType, "ServerBinding">>;
  const needed = requiredCapability(owned);
  if (needed !== null && !caps.includes(needed)) {
    return failure("missing_capability", `signer lacks ${needed}`);
  }
  if (statement.type === "OwnerDeviceCert") {
    // SAFETY: SignedStatement is not a discriminated union; `type` fixes the body.
    const granted = (statement as SignedStatement<"OwnerDeviceCert">).body.caps;
    if (!granted.every((cap) => caps.includes(cap))) {
      return failure("caps_escalation", "certificate grants capabilities its signer does not hold");
    }
  }
  return {
    ok: true,
    statement,
    authority: { kind: "owner_device", device_pub: statement.signer, caps: [...caps] },
  };
}

async function verifyGatewaySignedStatement<T extends "MembershipSnapshot" | "RootReset">(
  statement: SignedStatement<T>,
  binding: ServerBindingBody,
  label: "snapshot" | "root reset",
): Promise<VerifyResult<T>> {
  if (statement.signer !== binding.k_gw) {
    return failure("wrong_signer", `${label} is not signed by the binding's K_gw`);
  }
  if (!(await hasValidSignature(statement))) {
    return failure("bad_signature", "envelope signature does not verify");
  }
  if (statement.body.claw_id !== binding.claw_id) {
    return failure("wrong_claw", `${label} is for another claw`);
  }
  return { ok: true, statement, authority: { kind: "gateway" } };
}

export function verifyMembershipSnapshot(
  statement: SignedStatement<"MembershipSnapshot">,
  binding: ServerBindingBody,
): Promise<VerifyResult<"MembershipSnapshot">> {
  return verifyGatewaySignedStatement(statement, binding, "snapshot");
}

export function verifyRootResetSignature(
  statement: SignedStatement<"RootReset">,
  binding: ServerBindingBody,
): Promise<VerifyResult<"RootReset">> {
  return verifyGatewaySignedStatement(statement, binding, "root reset");
}

async function verifySelfSignedRedemption<T extends "InviteRedemption" | "NodeRedemption">(
  statement: SignedStatement<T>,
  expectedSigner: Ed25519PublicKey,
  wrongSignerMessage: string,
): Promise<VerifyResult<T>> {
  if (statement.signer !== expectedSigner) {
    return failure("wrong_signer", wrongSignerMessage);
  }
  if (!(await hasValidSignature(statement))) {
    return failure("bad_signature", "envelope signature does not verify");
  }
  return { ok: true, statement, authority: { kind: "self" } };
}

export function verifyInviteRedemptionSignature(
  statement: SignedStatement<"InviteRedemption">,
): Promise<VerifyResult<"InviteRedemption">> {
  return verifySelfSignedRedemption(
    statement,
    statement.body.device_pub,
    "redemption must be signed by its own device key",
  );
}

export function verifyNodeRedemptionSignature(
  statement: SignedStatement<"NodeRedemption">,
): Promise<VerifyResult<"NodeRedemption">> {
  return verifySelfSignedRedemption(
    statement,
    formatEd25519PublicKey(rawPublicKey(statement.body.peer_key)),
    "node redemption must be signed by its own peer key",
  );
}
