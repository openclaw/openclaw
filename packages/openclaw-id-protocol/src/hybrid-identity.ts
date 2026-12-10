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

export const HYBRID_IDENTITY_MAX_ENVELOPE_BYTES = 65_536;
export type HybridIdentityAlgorithm = "ed25519" | "ml-dsa-87";
export type HybridIdentitySigner = {
  alg: HybridIdentityAlgorithm;
  kid: string;
  public_key: string;
};
export type HybridIdentitySignature = { kid: string; sig: string };
export type IdentityProfile = "legacy1" | "ed25519-ml-dsa-87";
export type HybridIdentityKeySet = {
  signers: HybridIdentitySigner[];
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
export type HybridIdentityBindingTarget = {
  op: "bind_identity_key_set";
  operation_id: string;
  root_pub: Ed25519PublicKey;
  device_pub: Ed25519PublicKey;
  plan_digest: string;
  store_id: string;
  admission_digest: string;
};
export type HybridIdentityFloorTarget = Omit<HybridIdentityBindingTarget, "op"> & {
  op: "set_identity_floor";
  recovery_source_digest: string;
};
export type HybridIdentityMembershipBody = {
  claw_id: string;
  seq: number;
  target: HybridIdentityBindingTarget | HybridIdentityFloorTarget;
  issued_at: number;
};
export type HybridIdentityEnvelope<B extends JsonValue = JsonValue, V extends 2 | 4 = 2> = {
  v: V;
  type: string;
  profile: "ed25519-ml-dsa-87";
  signers: HybridIdentitySigner[];
  body: B;
  signatures: HybridIdentitySignature[];
};
export type HybridIdentityStatement = HybridIdentityEnvelope<HybridIdentityMembershipBody> & {
  type: "MembershipChange";
};
/** The platform supplies a maintained ML-DSA provider; the portable v1 path stays WebCrypto-only. */
export type MlDsa87Verifier = (
  publicKey: Bytes,
  message: Bytes,
  signature: Bytes,
) => Promise<boolean>;
export type HybridIdentitySigningProviders = {
  ed25519: (message: Bytes) => Promise<Uint8Array>;
  "ml-dsa-87": (message: Bytes) => Promise<Uint8Array>;
};
export type HybridIdentityFailure = {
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
export async function hybridIdentityDigest(value: Uint8Array): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-384", toBytes(value))));
}
export async function hybridIdentityKeyId(
  alg: HybridIdentityAlgorithm,
  publicKey: Uint8Array,
): Promise<string> {
  if (alg !== "ed25519" && alg !== "ml-dsa-87") {
    throw new Error("unknown hybrid identity algorithm");
  }
  if (publicKey.length !== (alg === "ed25519" ? 32 : 2592)) {
    throw new Error("wrong hybrid identity public key length");
  }
  return `k2:${await hybridIdentityDigest(concatBytes(utf8(`openclaw/key/v2\0${alg}\0`), publicKey))}`;
}
export async function hybridIdentitySigners(
  ed25519: Uint8Array,
  mlDsa87: Uint8Array,
): Promise<HybridIdentitySigner[]> {
  const entries: HybridIdentitySigner[] = [
    {
      alg: "ed25519",
      kid: await hybridIdentityKeyId("ed25519", ed25519),
      public_key: bytesToBase64url(ed25519),
    },
    {
      alg: "ml-dsa-87",
      kid: await hybridIdentityKeyId("ml-dsa-87", mlDsa87),
      public_key: bytesToBase64url(mlDsa87),
    },
  ];
  return entries.toSorted((a, b) => (a.kid < b.kid ? -1 : a.kid > b.kid ? 1 : 0));
}
export function hybridIdentitySigningInput(
  type: string,
  body: JsonValue,
  signers: HybridIdentitySigner[],
  version: 2 | 4 = 2,
): Bytes {
  return concatBytes(
    utf8(`openclaw/${type}/v${version}\0`),
    utf8(canonicalize({ v: version, type, profile: "ed25519-ml-dsa-87", signers, body })),
  );
}
/** Both explicit providers sign identical bytes. This package never creates or stores a key. */
export async function signHybridIdentityEnvelope(
  type: string,
  body: JsonValue,
  signers: HybridIdentitySigner[],
  providers: HybridIdentitySigningProviders,
  v: 2 | 4 = 2,
): Promise<string> {
  const message = hybridIdentitySigningInput(type, body, signers, v);
  const signatures = await Promise.all(
    signers.map(async (entry) => ({
      kid: entry.kid,
      sig: bytesToBase64url(await providers[entry.alg](message)),
    })),
  );
  const wire = canonicalize({ v, type, profile: "ed25519-ml-dsa-87", signers, body, signatures });
  parseHybridIdentityEnvelope(wire, type, v);
  for (const entry of signers) {
    if ((await hybridIdentityKeyId(entry.alg, base64urlToBytes(entry.public_key))) !== entry.kid) {
      throw new Error("hybrid identity signing key ID mismatch");
    }
  }
  return wire;
}
export function hybridIdentityPlanDigest(input: {
  claw_id: string;
  root_pub: Ed25519PublicKey;
  seq: number;
  device_pub: Ed25519PublicKey;
  operation_id: string;
  signers: HybridIdentitySigner[];
  store_id: string;
  admission_digest: string;
}): Promise<string> {
  return hybridIdentityDigest(
    concatBytes(utf8("openclaw/identity-upgrade-plan/v2\0"), utf8(canonicalize(input))),
  );
}
/** Canonical wire text preserves duplicate-key rejection across the outer RPC JSON decoder. */
export function parseHybridIdentityEnvelope(
  input: unknown,
  expectedType: string,
): HybridIdentityEnvelope;
export function parseHybridIdentityEnvelope<V extends 2 | 4>(
  input: unknown,
  expectedType: string,
  version: V,
): HybridIdentityEnvelope<JsonValue, V>;
export function parseHybridIdentityEnvelope(
  input: unknown,
  expectedType: string,
  version: 2 | 4 = 2,
): HybridIdentityEnvelope<JsonValue, 2 | 4> {
  if (
    typeof input !== "string" ||
    input.length > HYBRID_IDENTITY_MAX_ENVELOPE_BYTES ||
    utf8(input).length > HYBRID_IDENTITY_MAX_ENVELOPE_BYTES
  ) {
    return fail("bounded canonical hybrid identity text required");
  }
  const parsed: JsonValue = JSON.parse(input);
  if (canonicalize(parsed) !== input) {
    return fail("noncanonical hybrid identity JSON");
  }
  const r = object(parsed, ["v", "type", "profile", "signers", "body", "signatures"]);
  if (r.v !== version || r.type !== expectedType || r.profile !== "ed25519-ml-dsa-87") {
    return fail("wrong hybrid identity domain");
  }
  if (
    !Array.isArray(r.signers) ||
    r.signers.length !== 2 ||
    !Array.isArray(r.signatures) ||
    r.signatures.length !== 2
  ) {
    return fail("exactly two hybrid identity signers required");
  }
  const signers: HybridIdentitySigner[] = r.signers.map((value) => {
    const s = object(value, ["alg", "kid", "public_key"]);
    if (
      (s.alg !== "ed25519" && s.alg !== "ml-dsa-87") ||
      typeof s.kid !== "string" ||
      !/^k2:[0-9a-f]{96}$/.test(s.kid)
    ) {
      return fail("invalid hybrid identity signer");
    }
    return {
      alg: s.alg,
      kid: s.kid,
      public_key: encoded(s.public_key, s.alg === "ed25519" ? 32 : 2592),
    };
  });
  if (signers[0]!.kid >= signers[1]!.kid || new Set(signers.map((s) => s.alg)).size !== 2) {
    return fail("hybrid identity signer order or algorithms");
  }
  const signatures = r.signatures.map((value, i) => {
    const s = object(value, ["kid", "sig"]);
    const signer = signers[i]!;
    if (s.kid !== signer.kid) {
      return fail("hybrid identity signature order");
    }
    return { kid: signer.kid, sig: encoded(s.sig, signer.alg === "ed25519" ? 64 : 4627) };
  });
  return {
    v: version,
    type: expectedType,
    profile: "ed25519-ml-dsa-87",
    signers,
    // SAFETY: JSON.parse produced this body and canonicalize validated the complete JSON value.
    body: r.body as JsonValue,
    signatures,
  };
}
export function parseHybridIdentityStatement(
  input: unknown,
): { ok: true; statement: HybridIdentityStatement } | HybridIdentityFailure {
  try {
    const envelope = parseHybridIdentityEnvelope(input, "MembershipChange");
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
      return fail("invalid hybrid identity membership target");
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
    let target: HybridIdentityMembershipBody["target"];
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
    const body: HybridIdentityMembershipBody = {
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
      detail: error instanceof Error ? error.message : "invalid hybrid identity statement",
    };
  }
}
export async function verifyHybridIdentityEnvelope(
  envelope: HybridIdentityEnvelope<JsonValue, 2 | 4>,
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
    const message = hybridIdentitySigningInput(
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
      if ((await hybridIdentityKeyId(signer.alg, key)) !== signer.kid) {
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
export function hybridIdentityEd25519Signer(
  envelope: Pick<HybridIdentityEnvelope, "signers">,
): Ed25519PublicKey {
  const signer = envelope.signers.find((s) => s.alg === "ed25519");
  if (!signer) {
    throw new Error("missing Ed25519 signer");
  }
  return formatEd25519PublicKey(base64urlToBytes(signer.public_key));
}
