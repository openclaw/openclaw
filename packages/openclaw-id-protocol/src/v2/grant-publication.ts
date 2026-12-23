import { base64urlToBytes, bytesToBase64url, utf8, type Bytes } from "../bytes.js";
import { sha256 } from "../crypto.js";
import { canonicalize } from "../jcs.js";
import { hashBinding, type ClawBinding } from "./binding.js";
import type { MlDsa87Verifier } from "./browser-device.js";
import { digest, validateSigningKey } from "./ownership.js";

export type GrantPublication = Readonly<{
  membershipRevision: number;
  grantDigest: string;
  issuedAtMs: number;
}>;
export type GrantCheckpoint = GrantPublication &
  Readonly<{
    bindingDigest: string;
    publicationDigest: string;
  }>;
export type GrantPublicationState = Readonly<{
  binding: ClawBinding;
  bindingDigest: string;
  previous: GrantCheckpoint | null;
}>;

function validate({ membershipRevision, grantDigest, issuedAtMs }: GrantPublication) {
  digest(grantDigest);
  if (
    !Number.isSafeInteger(membershipRevision) ||
    membershipRevision < 0 ||
    !Number.isSafeInteger(issuedAtMs) ||
    issuedAtMs <= 0
  ) {
    throw new Error("Invalid grant publication revision or timestamp");
  }
}

export async function checkPinnedBinding(binding: ClawBinding, bindingDigest: string) {
  validateSigningKey(binding.gatewayKey);
  if (
    binding.v !== 2 ||
    binding.kind !== "claw-binding" ||
    binding.profile !== "ML-DSA-87" ||
    (await hashBinding(binding)) !== bindingDigest
  ) {
    throw new Error("Expected a pinned v2 binding");
  }
}

async function statement(state: GrantPublicationState, publication: GrantPublication) {
  const binding = { ...state.binding };
  const bindingDigest = digest(state.bindingDigest);
  const previous = state.previous === null ? null : { ...state.previous };
  const { membershipRevision, grantDigest, issuedAtMs } = publication;
  validate({ membershipRevision, grantDigest, issuedAtMs });
  await checkPinnedBinding(binding, bindingDigest);
  if (previous === null) {
    if (
      binding.revision !== 0 ||
      binding.predecessorDigest !== null ||
      grantDigest !== binding.grantDigest
    ) {
      throw new Error("Expected initial grant commitment");
    }
  } else {
    validate(previous);
    digest(previous.bindingDigest);
    if (issuedAtMs < previous.issuedAtMs) {
      throw new Error("Stale grant publication timestamp");
    }
    if (previous.bindingDigest !== bindingDigest) {
      if (
        binding.predecessorDigest !== previous.bindingDigest ||
        membershipRevision !== previous.membershipRevision ||
        grantDigest !== previous.grantDigest ||
        grantDigest !== binding.grantDigest
      ) {
        throw new Error("Key upgrade must preserve current grants");
      }
    } else if (
      membershipRevision < previous.membershipRevision ||
      (membershipRevision === previous.membershipRevision &&
        (grantDigest !== previous.grantDigest || issuedAtMs === previous.issuedAtMs))
    ) {
      throw new Error("Stale or conflicting grant publication");
    }
  }
  const body = {
    v: 2,
    kind: "grant-publication",
    profile: "ML-DSA-87",
    bindingDigest,
    predecessorDigest: previous === null ? null : digest(previous.publicationDigest),
    membershipRevision,
    grantDigest,
    issuedAtMs,
  };
  const message = utf8("openclaw/grant-publication/v2\0" + canonicalize(body));
  return { body, message, gatewayKey: binding.gatewayKey };
}

export async function signGrantPublication(
  state: GrantPublicationState,
  publication: GrantPublication,
  sign: (message: Bytes) => Promise<Bytes>,
) {
  const { body, message } = await statement(state, publication);
  const signature = await sign(message);
  if (signature.length !== 4627) {
    throw new Error("Invalid Gateway publication signature");
  }
  return canonicalize({ ...body, signature: bytesToBase64url(signature) });
}

export async function verifyGrantPublication(
  state: GrantPublicationState,
  text: string,
  verifier: MlDsa87Verifier,
): Promise<GrantCheckpoint | null> {
  try {
    if (typeof text !== "string" || text.length > 8192) {
      return null;
    }
    const input: unknown = JSON.parse(text);
    if (
      !input ||
      typeof input !== "object" ||
      !("signature" in input) ||
      typeof input.signature !== "string" ||
      input.signature.length !== 6170 ||
      !("membershipRevision" in input) ||
      typeof input.membershipRevision !== "number" ||
      !("issuedAtMs" in input) ||
      typeof input.issuedAtMs !== "number" ||
      !("grantDigest" in input) ||
      typeof input.grantDigest !== "string"
    ) {
      return null;
    }
    const { signature, membershipRevision, grantDigest, issuedAtMs } = input;
    const { body, message, gatewayKey } = await statement(state, {
      membershipRevision,
      grantDigest,
      issuedAtMs,
    });
    if (text !== canonicalize({ ...body, signature })) {
      return null;
    }
    const publicationDigest = bytesToBase64url(await sha256(message));
    if (
      !(await verifier.verify(base64urlToBytes(gatewayKey), message, base64urlToBytes(signature)))
    ) {
      return null;
    }
    return Object.freeze({
      bindingDigest: body.bindingDigest,
      membershipRevision,
      grantDigest,
      issuedAtMs,
      publicationDigest,
    });
  } catch {
    return null;
  }
}
