import type { Ed25519PublicKey } from "../keys.js";
import type { RootResetBody, SignedStatement } from "./types.js";
import {
  failure,
  verifyOwnerStatement,
  verifyRootResetSignature,
  type VerifyFailure,
  type VerifyOptions,
} from "./verify.js";

export type RootBinding = {
  root_pub: Ed25519PublicKey;
  binding: SignedStatement<"ServerBinding">;
};

export type RootResetEvidence = {
  previous_root_pub: Ed25519PublicKey;
  previous_binding: SignedStatement<"ServerBinding">;
  statement: SignedStatement<"RootReset">;
};

export type RootResetCheck = { ok: true; reset: RootResetBody } | VerifyFailure;

export async function verifyRootReset(
  current: RootBinding,
  reset: SignedStatement<"RootReset">,
  next: RootBinding,
  options: Pick<VerifyOptions, "now">,
): Promise<RootResetCheck> {
  const before = current.binding.body;
  const signed = await verifyRootResetSignature(reset, before);
  if (!signed.ok) {
    return signed;
  }
  const body = reset.body;
  if (body.binding_seq <= before.binding_seq) {
    return failure("rollback", `reset binding_seq ${body.binding_seq} <= ${before.binding_seq}`);
  }
  if (body.new_root_pub !== next.root_pub) {
    return failure("root_mismatch", "the reset names another root");
  }
  if (next.root_pub === current.root_pub) {
    return failure("reset_mismatch", "a reset must replace the root");
  }
  const verified = await verifyOwnerStatement(
    next.binding,
    { root_pub: next.root_pub },
    { now: options.now },
  );
  if (!verified.ok) {
    return verified;
  }
  const after = next.binding.body;
  if (after.claw_id !== before.claw_id) {
    return failure("wrong_claw", "the new binding is for another claw");
  }
  if (after.hostname !== before.hostname) {
    return failure("host_mismatch", "a reset keeps the hostname");
  }
  if (after.k_srv !== before.k_srv) {
    return failure("reset_mismatch", "a reset keeps K_srv");
  }
  if (after.k_gw === before.k_gw) {
    return failure("reset_mismatch", "a reset replaces K_gw");
  }
  if (after.binding_seq !== body.binding_seq) {
    return failure("reset_mismatch", "the new binding is not the one the reset names");
  }
  return { ok: true, reset: body };
}
