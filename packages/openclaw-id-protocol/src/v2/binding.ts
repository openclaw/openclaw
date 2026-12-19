import { base64urlToBytes, bytesToBase64url, utf8 } from "../bytes.js";
import { sha256 } from "../crypto.js";
import { canonicalize } from "../jcs.js";
import type { MlDsa87Verifier } from "./browser-device.js";
import {
  digest,
  initialTrustPin,
  signingKeyId,
  validateSigningKey,
  verifyOwnership,
  type OwnerContext,
  type OwnershipChallenge,
} from "./ownership.js";
import { kitIdentity } from "./recovery-kit.js";

type BindingKeys = { ownerKey: string; gatewayKey: string };
export type ClawBinding = Readonly<
  OwnerContext &
    BindingKeys & {
      v: 2;
      kind: "claw-binding";
      profile: "ML-DSA-87";
      hostname: string;
      revision: number;
      keyRevision: number;
      predecessorDigest: string | null;
      grantDigest: string;
    }
>;

export type BindingRequest = BindingKeys & {
  audience: string;
  challenge: string;
  grantDigest: string;
} & (
    | { kind: "setup"; initial: OwnerContext & { hostname: string } }
    | { kind: "upgrade"; current: ClawBinding; currentDigest: string }
  );

export function sameGeneration(a: { generation: string }, b: { generation: string }) {
  return a.generation === b.generation;
}

export function gatewayKeyId(publicKey: string) {
  return signingKeyId("gateway", publicKey);
}

export async function hashBinding(binding: ClawBinding) {
  return bytesToBase64url(await sha256(utf8(`openclaw/claw-binding/v2\0${canonicalize(binding)}`)));
}

export function signingPair(keys: BindingKeys, input: OwnershipChallenge) {
  const owner = Object.freeze(input);
  const { intent, bindingDigest, audience, challenge } = owner;
  const successorDigest = intent === "upgrade-signing-keys" ? owner.successorDigest : undefined;
  const gateway = `openclaw/gateway-binding/v2\0${canonicalize({ v: 2, profile: "ML-DSA-87", role: "gateway", intent, bindingDigest, successorDigest, audience, challenge })}`;
  async function verify(ownerProof: string, gatewayProof: string, verifier: MlDsa87Verifier) {
    return (
      (await verifyOwnership(owner, keys.ownerKey, ownerProof, verifier)) &&
      (await verifier.verify(
        base64urlToBytes(keys.gatewayKey),
        utf8(gateway),
        base64urlToBytes(gatewayProof),
      ))
    );
  }
  return { owner, gateway: utf8(gateway), verify };
}

export function signature(value: unknown) {
  if (typeof value !== "string" || value.length !== 6170) {
    throw new Error("Invalid binding signature");
  }
  return value;
}

export async function prepareClawBinding(request: BindingRequest) {
  const { kind, ownerKey, gatewayKey, audience, challenge, grantDigest } = request;
  if (kind !== "setup" && kind !== "upgrade") {
    throw new Error("Unsupported binding operation");
  }
  const current = kind === "upgrade" ? { ...request.current } : null;
  const predecessorDigest = kind === "upgrade" ? digest(request.currentDigest) : null;
  const source = kind === "setup" ? request.initial : current;
  if (
    !source ||
    Object.keys(request).length !== (current ? 8 : 7) ||
    (current &&
      (current.v !== 2 ||
        current.kind !== "claw-binding" ||
        current.profile !== "ML-DSA-87" ||
        Object.keys(current).length !== 15 ||
        !Number.isSafeInteger(current.revision) ||
        current.revision < 0 ||
        !Number.isSafeInteger(current.keyRevision) ||
        current.keyRevision < 0 ||
        current.keyRevision > current.revision ||
        current.ownerKey === current.gatewayKey ||
        (current.revision === 0 && current.predecessorDigest !== null)))
  ) {
    throw new Error("Invalid binding predecessor");
  }
  if (current) {
    digest(current.grantDigest);
    if (current.revision > 0) {
      digest(current.predecessorDigest ?? "");
    }
    validateSigningKey(current.gatewayKey);
  }
  const { hostname, rootPin, role } = source;
  if (
    role !== "owner" ||
    typeof hostname !== "string" ||
    hostname.length > 253 ||
    !hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    typeof audience !== "string" ||
    !audience.trim() ||
    audience.length > 256 ||
    ownerKey === gatewayKey ||
    (current &&
      (ownerKey === current.gatewayKey ||
        gatewayKey === current.ownerKey ||
        (ownerKey === current.ownerKey && gatewayKey === current.gatewayKey)))
  ) {
    throw new Error("Invalid claw binding");
  }
  const context: OwnerContext = { ...kitIdentity(source), role, rootPin: digest(rootPin) };
  digest(challenge);
  digest(grantDigest);
  const revision = current ? current.revision + 1 : 0;
  const keyRevision = current ? current.keyRevision + Number(ownerKey !== current.ownerKey) : 0;
  if (!Number.isSafeInteger(revision)) {
    throw new Error("Invalid binding revision");
  }
  const ownerKeyId = await signingKeyId("ownership", ownerKey);
  if (current) {
    validateSigningKey(gatewayKey);
    if ((await hashBinding(current)) !== predecessorDigest) {
      throw new Error("Current binding does not match pinned digest");
    }
  } else if (
    (await initialTrustPin(context, ownerKeyId, await gatewayKeyId(gatewayKey))) !== rootPin
  ) {
    throw new Error("Initial trust pin mismatch");
  }
  const binding: ClawBinding = Object.freeze({
    v: 2,
    kind: "claw-binding",
    profile: "ML-DSA-87",
    ...context,
    hostname,
    ownerKey,
    gatewayKey,
    revision,
    keyRevision,
    predecessorDigest,
    grantDigest,
  });
  const nextDigest = await hashBinding(binding);
  const next = signingPair(binding, {
    ...context,
    ownerKeyId,
    keyRevision,
    challenge,
    audience,
    intent: current ? "accept-signing-keys" : "establish-binding",
    bindingDigest: nextDigest,
  });
  const prior =
    current && predecessorDigest
      ? signingPair(current, {
          ...context,
          ownerKeyId: await signingKeyId("ownership", current.ownerKey),
          keyRevision: current.keyRevision,
          challenge,
          audience,
          intent: "upgrade-signing-keys",
          bindingDigest: predecessorDigest,
          successorDigest: nextDigest,
        })
      : null;

  async function verify(text: string, verifier: MlDsa87Verifier): Promise<boolean> {
    try {
      if (typeof text !== "string" || text.length > 49152) {
        return false;
      }
      const proof: unknown = JSON.parse(text);
      if (!proof || typeof proof !== "object" || !("owner" in proof) || !("gateway" in proof)) {
        return false;
      }
      const owner = signature(proof.owner);
      const gateway = signature(proof.gateway);
      const approvals =
        prior && "currentOwner" in proof && "currentGateway" in proof
          ? {
              currentOwner: signature(proof.currentOwner),
              currentGateway: signature(proof.currentGateway),
            }
          : null;
      if (text !== canonicalize({ binding, owner, gateway, ...approvals })) {
        return false;
      }
      if (
        prior &&
        (!approvals ||
          !(await prior.verify(approvals.currentOwner, approvals.currentGateway, verifier)))
      ) {
        return false;
      }
      return await next.verify(owner, gateway, verifier);
    } catch {
      return false;
    }
  }

  return Object.freeze({
    binding,
    bindingDigest: nextDigest,
    owner: next.owner,
    gateway: next.gateway,
    currentOwner: prior?.owner,
    currentGateway: prior?.gateway,
    verify,
  });
}
