import { base64urlToBytes, bytesToBase64url, concatBytes, utf8 } from "../bytes.js";
import { verifyEd25519, type StatementSigner } from "../crypto.js";
import { canonicalize } from "../jcs.js";
import {
  formatEd25519PublicKey,
  isClawId,
  isEd25519PublicKey,
  rawPublicKey,
  type Ed25519PublicKey,
} from "../keys.js";

const DOMAIN = utf8("openclaw/claw-succession/v2\0");
const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;

export type ClawSuccessionBody = Readonly<{
  audience: string;
  hostname: string;
  predecessorClawId: string;
  predecessorBindingSeq: number;
  successorClawId: string;
  successorBindingDigest: string;
}>;

export type ClawSuccession = Readonly<{
  body: ClawSuccessionBody;
  signer: Ed25519PublicKey;
  signature: string;
}>;

/** The predecessor's binding as the verifier stores it. */
export type SuccessionPredecessor = Readonly<{
  clawId: string;
  hostname: string;
  bindingSeq: number;
  gatewayKey: Ed25519PublicKey;
}>;

export type SuccessionExpectation = Readonly<{
  audience: string;
  predecessor: SuccessionPredecessor;
  successorClawId: string;
  successorBindingDigest: string;
}>;

const BODY_KEYS = [
  "audience",
  "hostname",
  "predecessorBindingSeq",
  "predecessorClawId",
  "successorBindingDigest",
  "successorClawId",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  const actual = Object.keys(value).toSorted();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

function isAudience(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) {
    return false;
  }
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch {
    return false;
  }
}

function decodesTo(text: unknown, length: number): text is string {
  if (typeof text !== "string") {
    return false;
  }
  try {
    return base64urlToBytes(text).length === length;
  } catch {
    return false;
  }
}

function parseBody(value: unknown): ClawSuccessionBody | null {
  if (!isRecord(value) || !hasExactKeys(value, BODY_KEYS)) {
    return null;
  }
  const {
    audience,
    hostname,
    predecessorClawId,
    predecessorBindingSeq,
    successorClawId,
    successorBindingDigest,
  } = value;
  if (
    !isAudience(audience) ||
    typeof hostname !== "string" ||
    !HOSTNAME_RE.test(hostname) ||
    !isClawId(predecessorClawId) ||
    typeof predecessorBindingSeq !== "number" ||
    !Number.isSafeInteger(predecessorBindingSeq) ||
    predecessorBindingSeq < 1 ||
    !isClawId(successorClawId) ||
    successorClawId === predecessorClawId ||
    !decodesTo(successorBindingDigest, 32)
  ) {
    return null;
  }
  return {
    audience,
    hostname,
    predecessorClawId,
    predecessorBindingSeq,
    successorClawId,
    successorBindingDigest,
  };
}

/** Parses an untrusted succession record; returns null for any shape it does not define. */
export function parseClawSuccession(value: unknown): ClawSuccession | null {
  if (!isRecord(value) || !hasExactKeys(value, ["body", "signature", "signer"])) {
    return null;
  }
  const body = parseBody(value.body);
  const { signer, signature } = value;
  if (!body || !isEd25519PublicKey(signer) || !decodesTo(signature, 64)) {
    return null;
  }
  return { body, signer, signature };
}

function signingInput(body: ClawSuccessionBody) {
  return concatBytes(DOMAIN, utf8(canonicalize(body)));
}

/** Signs the handover with the predecessor's Gateway key. */
export async function signClawSuccession(
  body: ClawSuccessionBody,
  gatewayKey: StatementSigner,
): Promise<ClawSuccession> {
  const parsed = parseBody(body);
  if (!parsed) {
    throw new Error("Invalid claw succession");
  }
  const signature = await gatewayKey.sign(signingInput(parsed));
  return {
    body: parsed,
    signer: formatEd25519PublicKey(gatewayKey.publicKey),
    signature: bytesToBase64url(signature),
  };
}

/**
 * Verifies that the predecessor's current Gateway key handed this address to exactly the
 * expected successor. Proves continuity of address only; it grants no successor authority.
 */
export async function verifyClawSuccession(
  value: unknown,
  expected: SuccessionExpectation,
): Promise<ClawSuccession | null> {
  const record = parseClawSuccession(value);
  if (!record) {
    return null;
  }
  const { body } = record;
  const { predecessor } = expected;
  if (
    record.signer !== predecessor.gatewayKey ||
    body.audience !== expected.audience ||
    body.hostname !== predecessor.hostname ||
    body.predecessorClawId !== predecessor.clawId ||
    body.predecessorBindingSeq !== predecessor.bindingSeq ||
    body.successorClawId !== expected.successorClawId ||
    body.successorBindingDigest !== expected.successorBindingDigest
  ) {
    return null;
  }
  const valid = await verifyEd25519(
    rawPublicKey(record.signer),
    signingInput(body),
    base64urlToBytes(record.signature),
  );
  return valid ? record : null;
}

/**
 * For a client that pins the predecessor's Gateway key: verifies the handover named in a
 * retirement and returns where the address went.
 */
export async function verifyPinnedClawSuccession(
  value: unknown,
  pinned: Pick<SuccessionPredecessor, "clawId" | "gatewayKey">,
): Promise<ClawSuccessionBody | null> {
  const record = parseClawSuccession(value);
  if (
    !record ||
    record.signer !== pinned.gatewayKey ||
    record.body.predecessorClawId !== pinned.clawId
  ) {
    return null;
  }
  const valid = await verifyEd25519(
    rawPublicKey(record.signer),
    signingInput(record.body),
    base64urlToBytes(record.signature),
  );
  return valid ? record.body : null;
}
