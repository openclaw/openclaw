import { fingerprint, type Ed25519PublicKey, type KeyFingerprint } from "../keys.js";
import { verifyRootReset, type RootBinding, type RootResetEvidence } from "./reset.js";
import type { ServerBindingBody } from "./types.js";
import {
  failure,
  verifyOwnerStatement,
  type TrustAnchor,
  type VerifyFailure,
  type VerifyOptions,
} from "./verify.js";

export type ClawPin = {
  claw_id: string | null;
  root_fp: KeyFingerprint;
  binding_seq: number;
  k_gw?: Ed25519PublicKey;
};

export type BindingEvidence = RootBinding & {
  reset?: RootResetEvidence;
};

/** Result of {@link verifyBindingForPin}. */
export type BindingCheck =
  | { ok: true; binding: ServerBindingBody; anchor: TrustAnchor; pin: ClawPin }
  | VerifyFailure;

type PinContext = Omit<VerifyOptions, "owners"> & { host: string };

export async function verifyBindingForPin(
  evidence: BindingEvidence,
  pin: ClawPin,
  context: PinContext,
): Promise<BindingCheck> {
  if ((await fingerprint(evidence.root_pub)) === pin.root_fp) {
    return verifyUnderPin(evidence, pin, context);
  }
  const reset = evidence.reset;
  if (!reset) {
    return failure("root_mismatch", "descriptor root is not the pinned root");
  }
  const previous = { root_pub: reset.previous_root_pub, binding: reset.previous_binding };
  if ((await fingerprint(previous.root_pub)) !== pin.root_fp) {
    return failure("root_mismatch", "root reset does not start at the pinned root");
  }
  if (pin.k_gw === undefined || previous.binding.body.k_gw !== pin.k_gw) {
    return failure("root_mismatch", "root reset is not from the pinned K_gw");
  }
  const before = await verifyUnderPin(previous, pin, context);
  if (!before.ok) {
    return failure("root_mismatch", `root reset predecessor: ${before.code}`);
  }
  const checked = await verifyRootReset(previous, reset.statement, evidence, context);
  if (!checked.ok) {
    return failure("root_mismatch", `root reset: ${checked.code}`);
  }
  return failure("owner_reset", "the owner reset access to this claw");
}

async function verifyUnderPin(
  evidence: RootBinding,
  pin: ClawPin,
  context: PinContext,
): Promise<BindingCheck> {
  const anchor: TrustAnchor = { root_pub: evidence.root_pub };
  const verified = await verifyOwnerStatement(evidence.binding, anchor, context);
  if (!verified.ok) {
    return verified;
  }
  const binding = evidence.binding.body;
  if (pin.claw_id !== null && binding.claw_id !== pin.claw_id) {
    return failure("wrong_claw", "binding is for another claw");
  }
  if (binding.hostname !== context.host) {
    return failure("host_mismatch", "binding hostname is not this origin");
  }
  if (binding.binding_seq < pin.binding_seq) {
    return failure("rollback", `binding_seq ${binding.binding_seq} < pinned ${pin.binding_seq}`);
  }
  return {
    ok: true,
    binding,
    anchor,
    pin: {
      claw_id: binding.claw_id,
      root_fp: pin.root_fp,
      binding_seq: binding.binding_seq,
      k_gw: binding.k_gw,
    },
  };
}
