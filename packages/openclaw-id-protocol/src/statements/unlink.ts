import { hasValidSignature } from "./envelope.js";
import type { ClawPin } from "./pin.js";
import type { ClawUnlinkBody, ServerBindingBody, SignedStatement } from "./types.js";
import { failure, type VerifyFailure } from "./verify.js";

export type ClawUnlinkCheck = { ok: true; unlink: ClawUnlinkBody } | VerifyFailure;

async function verifyUnlink(
  statement: SignedStatement<"ClawUnlink">,
  k_gw: string | undefined,
  claw_id: string | null,
  binding_seq: number,
  target: "current" | "pinned",
): Promise<ClawUnlinkCheck> {
  if (k_gw === undefined || statement.signer !== k_gw) {
    return failure(
      "wrong_signer",
      `unlink is not signed by the ${target === "current" ? "current binding's" : "pinned"} K_gw`,
    );
  }
  if (!(await hasValidSignature(statement))) {
    return failure("bad_signature", "envelope signature does not verify");
  }
  const body = statement.body;
  if (claw_id === null || body.claw_id !== claw_id) {
    return failure(
      "wrong_claw",
      target === "current" ? "unlink is for another claw" : "unlink is not for the pinned claw",
    );
  }
  if (body.binding_seq < binding_seq) {
    return failure("rollback", `unlink binding_seq ${body.binding_seq} < ${target} ${binding_seq}`);
  }
  if (target === "current" && body.binding_seq > binding_seq) {
    return failure(
      "not_yet_valid",
      `unlink binding_seq ${body.binding_seq} > current ${binding_seq}`,
    );
  }
  return { ok: true, unlink: body };
}

export function verifyClawUnlink(
  statement: SignedStatement<"ClawUnlink">,
  binding: ServerBindingBody,
): Promise<ClawUnlinkCheck> {
  return verifyUnlink(statement, binding.k_gw, binding.claw_id, binding.binding_seq, "current");
}

export function verifyClawUnlinkForPin(
  statement: SignedStatement<"ClawUnlink">,
  pin: ClawPin,
): Promise<ClawUnlinkCheck> {
  return verifyUnlink(statement, pin.k_gw, pin.claw_id, pin.binding_seq, "pinned");
}
