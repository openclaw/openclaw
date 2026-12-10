import {
  base64urlToBytes,
  bytesToBase64url,
  bytesToHex,
  concatBytes,
  toBytes,
  utf8,
  type Bytes,
} from "./bytes.js";
import { verifyEd25519 } from "./crypto.js";
import { canonicalize, type JsonValue } from "./jcs.js";
import {
  formatEd25519PublicKey,
  isClawId,
  isEd25519PublicKey,
  isRandomId,
  type Ed25519PublicKey,
} from "./keys.js";

export const BRIDGE87_MAX_ENVELOPE_BYTES = 65_536;
export type Bridge87Algorithm = "ed25519" | "ml-dsa-87";
export type Bridge87Signer = { alg: Bridge87Algorithm; kid: string; public_key: string };
export type Bridge87Signature = { kid: string; sig: string };
export type IdentityProfile = "legacy1" | "bridge87";
export type Bridge87IdentityKeySet = {
  signers: Bridge87Signer[];
  operation_id: string;
  digest: string;
  plan_digest: string;
  store_id: string;
  admission_digest: string;
  bound_seq: number;
  floor: IdentityProfile;
  recovery?: {
    binding_seq: number;
    membership_seq: number;
    observed_at: number;
    plan_digest: string;
    source_digest: string;
    store_id: string;
  };
  floor_operation?: { operation_id: string; digest: string; seq: number };
};
export type Bridge87BindingTarget = {
  op: "bind_identity_key_set";
  operation_id: string;
  root_pub: Ed25519PublicKey;
  device_pub: Ed25519PublicKey;
  plan_digest: string;
  store_id: string;
  admission_digest: string;
};
export type Bridge87FloorTarget = Omit<Bridge87BindingTarget, "op"> & {
  op: "set_identity_floor";
  recovery_source_digest: string;
};
export type Bridge87MembershipBody = {
  claw_id: string;
  seq: number;
  target: Bridge87BindingTarget | Bridge87FloorTarget;
  issued_at: number;
};
export type Bridge87Envelope<B extends JsonValue = JsonValue, V extends 2 | 4 = 2> = {
  v: V;
  type: string;
  profile: "bridge87";
  signers: Bridge87Signer[];
  body: B;
  signatures: Bridge87Signature[];
};
export type Bridge87Statement = Bridge87Envelope<Bridge87MembershipBody> & {
  type: "MembershipChange";
};
/** The platform supplies a maintained ML-DSA provider; the portable v1 path stays WebCrypto-only. */
export type MlDsa87Verifier = (
  publicKey: Bytes,
  message: Bytes,
  signature: Bytes,
) => Promise<boolean>;
export type Bridge87SigningProviders = {
  ed25519: (message: Bytes) => Promise<Uint8Array>;
  "ml-dsa-87": (message: Bytes) => Promise<Uint8Array>;
};
export type Bridge87Failure = {
  ok: false;
  code: "malformed" | "bad_signature" | "unsupported";
  detail: string;
};

const fail = (detail: string): never => {
  throw new Error(detail);
};
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return fail("expected object");
  }
  // SAFETY: the preceding guard excludes null, primitives, and arrays; values stay unknown.
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(record, key))
  ) {
    return fail("unexpected object members");
  }
  return record;
}
function encoded(value: unknown, length: number): string {
  if (typeof value !== "string" || base64urlToBytes(value).length !== length) {
    return fail("wrong encoded length");
  }
  return value;
}
function seconds(value: unknown, positive = false): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (positive ? 1 : 0)) {
    return fail("invalid integer");
  }
  return value;
}
export async function bridge87Digest(value: Uint8Array): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-384", toBytes(value))));
}
export async function bridge87KeyId(
  alg: Bridge87Algorithm,
  publicKey: Uint8Array,
): Promise<string> {
  if (alg !== "ed25519" && alg !== "ml-dsa-87") {
    throw new Error("unknown bridge87 algorithm");
  }
  if (publicKey.length !== (alg === "ed25519" ? 32 : 2592)) {
    throw new Error("wrong bridge87 public key length");
  }
  return `k2:${await bridge87Digest(concatBytes(utf8(`openclaw/key/v2\0${alg}\0`), publicKey))}`;
}
export async function bridge87Signers(
  ed25519: Uint8Array,
  mlDsa87: Uint8Array,
): Promise<Bridge87Signer[]> {
  const entries: Bridge87Signer[] = [
    {
      alg: "ed25519",
      kid: await bridge87KeyId("ed25519", ed25519),
      public_key: bytesToBase64url(ed25519),
    },
    {
      alg: "ml-dsa-87",
      kid: await bridge87KeyId("ml-dsa-87", mlDsa87),
      public_key: bytesToBase64url(mlDsa87),
    },
  ];
  return entries.toSorted((a, b) => (a.kid < b.kid ? -1 : a.kid > b.kid ? 1 : 0));
}
export function bridge87SigningInput<B extends JsonValue>(
  type: string,
  body: B,
  signers: Bridge87Signer[],
  version: 2 | 4 = 2,
): Bytes {
  return concatBytes(
    utf8(`openclaw/${type}/v${version}\0`),
    utf8(canonicalize({ v: version, type, profile: "bridge87", signers, body })),
  );
}
/** Both explicit providers sign identical bytes. This package never creates or stores a key. */
export async function signBridge87Envelope<B extends JsonValue>(
  type: string,
  body: B,
  signers: Bridge87Signer[],
  providers: Bridge87SigningProviders,
  v: 2 | 4 = 2,
): Promise<string> {
  const message = bridge87SigningInput(type, body, signers, v);
  const signatures = await Promise.all(
    signers.map(async (entry) => ({
      kid: entry.kid,
      sig: bytesToBase64url(await providers[entry.alg](message)),
    })),
  );
  const wire = canonicalize({ v, type, profile: "bridge87", signers, body, signatures });
  parseBridge87Envelope(wire, type, v);
  for (const entry of signers) {
    if ((await bridge87KeyId(entry.alg, base64urlToBytes(entry.public_key))) !== entry.kid) {
      throw new Error("bridge87 signing key ID mismatch");
    }
  }
  return wire;
}
export function bridge87PlanDigest(input: {
  claw_id: string;
  root_pub: Ed25519PublicKey;
  seq: number;
  device_pub: Ed25519PublicKey;
  operation_id: string;
  signers: Bridge87Signer[];
  store_id: string;
  admission_digest: string;
}): Promise<string> {
  return bridge87Digest(
    concatBytes(utf8("openclaw/identity-upgrade-plan/v2\0"), utf8(canonicalize(input))),
  );
}
/** Canonical wire text preserves duplicate-key rejection across the outer RPC JSON decoder. */
export function parseBridge87Envelope(
  input: unknown,
  expectedType: string,
): Bridge87Envelope<JsonValue, 2>;
export function parseBridge87Envelope<V extends 2 | 4>(
  input: unknown,
  expectedType: string,
  version: V,
): Bridge87Envelope<JsonValue, V>;
export function parseBridge87Envelope(
  input: unknown,
  expectedType: string,
  version: 2 | 4 = 2,
): Bridge87Envelope<JsonValue, 2 | 4> {
  if (
    typeof input !== "string" ||
    input.length > BRIDGE87_MAX_ENVELOPE_BYTES ||
    utf8(input).length > BRIDGE87_MAX_ENVELOPE_BYTES
  ) {
    return fail("bounded canonical bridge87 text required");
  }
  const parsed: JsonValue = JSON.parse(input);
  if (canonicalize(parsed) !== input) {
    return fail("noncanonical bridge87 JSON");
  }
  const r = object(parsed, ["v", "type", "profile", "signers", "body", "signatures"]);
  if (r.v !== version || r.type !== expectedType || r.profile !== "bridge87") {
    return fail("wrong bridge87 domain");
  }
  if (
    !Array.isArray(r.signers) ||
    r.signers.length !== 2 ||
    !Array.isArray(r.signatures) ||
    r.signatures.length !== 2
  ) {
    return fail("exactly two bridge87 signers required");
  }
  const signers: Bridge87Signer[] = r.signers.map((value) => {
    const s = object(value, ["alg", "kid", "public_key"]);
    if (
      (s.alg !== "ed25519" && s.alg !== "ml-dsa-87") ||
      typeof s.kid !== "string" ||
      !/^k2:[0-9a-f]{96}$/.test(s.kid)
    ) {
      return fail("invalid bridge87 signer");
    }
    return {
      alg: s.alg,
      kid: s.kid,
      public_key: encoded(s.public_key, s.alg === "ed25519" ? 32 : 2592),
    };
  });
  if (signers[0]!.kid >= signers[1]!.kid || new Set(signers.map((s) => s.alg)).size !== 2) {
    return fail("bridge87 signer order or algorithms");
  }
  const signatures = r.signatures.map((value, i) => {
    const s = object(value, ["kid", "sig"]);
    const signer = signers[i]!;
    if (s.kid !== signer.kid) {
      return fail("bridge87 signature order");
    }
    return { kid: signer.kid, sig: encoded(s.sig, signer.alg === "ed25519" ? 64 : 4627) };
  });
  return {
    v: version,
    type: expectedType,
    profile: "bridge87",
    signers,
    // SAFETY: JSON.parse produced this body and canonicalize validated the complete JSON value.
    body: r.body as JsonValue,
    signatures,
  };
}
export function parseBridge87Statement(
  input: unknown,
): { ok: true; statement: Bridge87Statement } | Bridge87Failure {
  try {
    const envelope = parseBridge87Envelope(input, "MembershipChange");
    const b = object(envelope.body, ["claw_id", "seq", "target", "issued_at"]);
    const floor =
      typeof b.target === "object" &&
      b.target !== null &&
      "op" in b.target &&
      b.target.op === "set_identity_floor";
    const t = object(b.target, [
      "op",
      "operation_id",
      "root_pub",
      "device_pub",
      "plan_digest",
      "store_id",
      "admission_digest",
      ...(floor ? ["recovery_source_digest"] : []),
    ]);
    if (
      !isClawId(b.claw_id) ||
      (t.op !== "bind_identity_key_set" && t.op !== "set_identity_floor") ||
      !isRandomId(t.operation_id) ||
      !isEd25519PublicKey(t.root_pub) ||
      !isEd25519PublicKey(t.device_pub) ||
      typeof t.plan_digest !== "string" ||
      !/^[0-9a-f]{96}$/.test(t.plan_digest) ||
      typeof t.store_id !== "string" ||
      !/^[0-9a-f]{96}$/.test(t.store_id)
    ) {
      return fail("invalid bridge87 membership target");
    }
    if (typeof t.admission_digest !== "string" || !/^[0-9a-f]{96}$/.test(t.admission_digest)) {
      return fail("invalid owner admission");
    }
    const common = {
      operation_id: t.operation_id,
      root_pub: t.root_pub,
      device_pub: t.device_pub,
      plan_digest: t.plan_digest,
      store_id: t.store_id,
      admission_digest: t.admission_digest,
    };
    let target: Bridge87MembershipBody["target"];
    if (t.op === "set_identity_floor") {
      if (
        typeof t.recovery_source_digest !== "string" ||
        !/^[0-9a-f]{96}$/.test(t.recovery_source_digest)
      ) {
        return fail("invalid recovery source");
      }
      target = { ...common, op: t.op, recovery_source_digest: t.recovery_source_digest };
    } else {
      target = { ...common, op: t.op };
    }
    const body: Bridge87MembershipBody = {
      claw_id: b.claw_id,
      seq: seconds(b.seq, true),
      issued_at: seconds(b.issued_at),
      target,
    };
    return { ok: true, statement: { ...envelope, type: "MembershipChange", body } };
  } catch (error) {
    return {
      ok: false,
      code: "malformed",
      detail: error instanceof Error ? error.message : "invalid bridge87 statement",
    };
  }
}
export async function verifyBridge87Envelope(
  envelope: Bridge87Envelope<JsonValue, 2 | 4>,
  verifyMlDsa87: MlDsa87Verifier,
): Promise<boolean> {
  try {
    if (
      envelope.signers.length !== 2 ||
      envelope.signatures.length !== 2 ||
      new Set(envelope.signers.map((s) => s.alg)).size !== 2 ||
      envelope.signers[0]!.kid >= envelope.signers[1]!.kid
    ) {
      return false;
    }
    const message = bridge87SigningInput(
      envelope.type,
      envelope.body,
      envelope.signers,
      envelope.v,
    );
    for (let i = 0; i < envelope.signers.length; i++) {
      const signer = envelope.signers[i]!;
      const key = base64urlToBytes(signer.public_key);
      const signature = base64urlToBytes(envelope.signatures[i]!.sig);
      if (
        envelope.signatures[i]!.kid !== signer.kid ||
        signature.length !== (signer.alg === "ed25519" ? 64 : 4627)
      ) {
        return false;
      }
      if ((await bridge87KeyId(signer.alg, key)) !== signer.kid) {
        return false;
      }
      if (
        !(await (signer.alg === "ed25519"
          ? verifyEd25519(key, message, signature)
          : verifyMlDsa87(key, message, signature)))
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
export function bridge87Ed25519Signer(
  envelope: Pick<Bridge87Envelope, "signers">,
): Ed25519PublicKey {
  const signer = envelope.signers.find((s) => s.alg === "ed25519");
  if (!signer) {
    throw new Error("missing Ed25519 signer");
  }
  return formatEd25519PublicKey(base64urlToBytes(signer.public_key));
}
