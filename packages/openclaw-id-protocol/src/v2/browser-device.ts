import {
  base64urlToBytes,
  bytesToBase64url,
  concatBytes,
  toBytes,
  utf8,
  type Bytes,
} from "../bytes.js";
import { randomBytes, verifyEd25519 } from "../crypto.js";
import { canonicalize } from "../jcs.js";

const ML_DSA = "ML-DSA-87";

export type BrowserDeviceKeys = Readonly<{ ed25519: string; mlDsa87: string }>;
export type BrowserDeviceHandles<Handle> = Readonly<{ ed25519: CryptoKey; mlDsa87: Handle }>;
export type MlDsa87Verifier = {
  verify(publicKey: Bytes, message: Bytes, signature: Bytes): Promise<boolean>;
};
export type MlDsa87Provider<Handle> = MlDsa87Verifier & {
  generate(): Promise<{ publicKey: Bytes; handle: Handle }>;
  sign(handle: Handle, message: Bytes): Promise<Bytes>;
};

async function generatePair(name: string) {
  const pair = await crypto.subtle.generateKey(name, false, ["sign", "verify"]);
  if (!("privateKey" in pair)) {
    throw new Error(`Expected ${name} key pair`);
  }
  return pair;
}

export async function mlDsa87PublicKey(key: CryptoKey) {
  const jwk = await crypto.subtle.exportKey("jwk", key);
  if (!("pub" in jwk) || typeof jwk.pub !== "string") {
    throw new Error("Missing ML-DSA-87 public key");
  }
  return base64urlToBytes(jwk.pub);
}

export const nativeMlDsa87: MlDsa87Provider<CryptoKey> = {
  async generate() {
    const pair = await generatePair(ML_DSA);
    return { publicKey: await mlDsa87PublicKey(pair.publicKey), handle: pair.privateKey };
  },
  async sign(handle, message) {
    return new Uint8Array(await crypto.subtle.sign(ML_DSA, handle, message));
  },
  async verify(publicKey, message, signature) {
    const jwk = { kty: "AKP", alg: ML_DSA, pub: bytesToBase64url(publicKey) };
    const key = await crypto.subtle.importKey("jwk", jwk, ML_DSA, false, ["verify"]);
    return crypto.subtle.verify(ML_DSA, key, signature, message);
  },
};

export async function createBrowserDevice<Handle>(provider: MlDsa87Provider<Handle>) {
  const ed = await generatePair("Ed25519");
  const pq = await provider.generate();
  const keys = {
    ed25519: bytesToBase64url(new Uint8Array(await crypto.subtle.exportKey("raw", ed.publicKey))),
    mlDsa87: bytesToBase64url(pq.publicKey),
  };
  const handles = { ed25519: ed.privateKey, mlDsa87: pq.handle };
  const signer = await restoreBrowserDevice(keys, handles, provider);
  return { handles, signer };
}

export async function restoreBrowserDevice<Handle>(
  expected: BrowserDeviceKeys,
  handles: BrowserDeviceHandles<Handle>,
  provider: MlDsa87Provider<Handle>,
) {
  const { ed25519, mlDsa87 } = handles;
  if (
    !ed25519 ||
    ed25519.extractable ||
    ed25519.type !== "private" ||
    ed25519.algorithm.name !== "Ed25519" ||
    mlDsa87 == null
  ) {
    throw new Error("Browser device requires its original key handles");
  }
  const keys = Object.freeze({ ed25519: expected.ed25519, mlDsa87: expected.mlDsa87 });
  async function sign(bytes: Bytes) {
    const [ed, pq] = await Promise.all([
      crypto.subtle.sign("Ed25519", ed25519, bytes),
      provider.sign(mlDsa87, toBytes(bytes)),
    ]);
    return { ed25519: new Uint8Array(ed), mlDsa87: pq };
  }
  const challenge = concatBytes(utf8("openclaw/browser-device/key-check/v2\0"), randomBytes(32));
  const keyCheck = await sign(challenge);
  if (!(await verifyBrowserSignatures(keys, challenge, keyCheck, provider))) {
    throw new Error("Browser device keys do not match enrollment");
  }
  return {
    keys,
    async sign(context: BrowserDeviceContext) {
      const proof = await sign(browserDeviceSigningBytes(keys, context));
      if (proof.mlDsa87.length !== 4627) {
        throw new Error("Invalid ML-DSA-87 signature size");
      }
      return { ed25519: bytesToBase64url(proof.ed25519), mlDsa87: bytesToBase64url(proof.mlDsa87) };
    },
  };
}

async function verifyBrowserSignatures(
  keys: BrowserDeviceKeys,
  bytes: Bytes,
  proof: { ed25519: Bytes; mlDsa87: Bytes },
  verifier: MlDsa87Verifier,
) {
  try {
    if (
      keys.ed25519.length !== 43 ||
      keys.mlDsa87.length !== 3456 ||
      proof.ed25519.length !== 64 ||
      proof.mlDsa87.length !== 4627
    ) {
      return false;
    }
    const pq = base64urlToBytes(keys.mlDsa87);
    const message = toBytes(bytes);
    const signature = toBytes(proof.mlDsa87);
    return (
      (await verifyEd25519(base64urlToBytes(keys.ed25519), message, proof.ed25519)) &&
      (await verifier.verify(pq, message, signature))
    );
  } catch {
    return false;
  }
}

export type BrowserDeviceContext = Readonly<{
  clawId: string;
  generation: string;
  role: "owner" | "member" | "node";
  purpose: "enroll" | "channel" | "statement";
  payload: Bytes;
}>;

function validPair(value: unknown): value is BrowserDeviceKeys {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).length === 2 &&
    Object.hasOwn(value, "ed25519") &&
    Object.hasOwn(value, "mlDsa87") &&
    "ed25519" in value &&
    "mlDsa87" in value &&
    typeof value.ed25519 === "string" &&
    typeof value.mlDsa87 === "string"
  );
}

export function browserDeviceSigningBytes(
  keys: BrowserDeviceKeys,
  context: BrowserDeviceContext,
): Bytes {
  const { clawId, generation, role, purpose, payload } = context;
  if (
    !validPair(keys) ||
    keys.ed25519.length !== 43 ||
    keys.mlDsa87.length !== 3456 ||
    base64urlToBytes(keys.ed25519).length !== 32 ||
    base64urlToBytes(keys.mlDsa87).length !== 2592 ||
    Object.keys(context).length !== 5 ||
    typeof clawId !== "string" ||
    !clawId ||
    typeof generation !== "string" ||
    !generation ||
    (role !== "owner" && role !== "member" && role !== "node") ||
    !["enroll", "channel", "statement"].includes(purpose) ||
    !(payload instanceof Uint8Array) ||
    !payload.length
  ) {
    throw new Error("Invalid browser device signing context");
  }
  return utf8(
    (role === "node" ? "openclaw/node-device/v2\0" : "openclaw/browser-device/v2\0") +
      canonicalize({
        v: 2,
        profile: "Ed25519+ML-DSA-87",
        keys,
        clawId,
        generation,
        role,
        purpose,
        payload: bytesToBase64url(payload),
      }),
  );
}

export async function verifyBrowserDeviceProof(
  keys: BrowserDeviceKeys,
  context: BrowserDeviceContext,
  proof: unknown,
  verifier: MlDsa87Verifier,
): Promise<boolean> {
  try {
    if (!validPair(proof) || proof.ed25519.length !== 86 || proof.mlDsa87.length !== 6170) {
      return false;
    }
    return await verifyBrowserSignatures(
      keys,
      browserDeviceSigningBytes(keys, context),
      { ed25519: base64urlToBytes(proof.ed25519), mlDsa87: base64urlToBytes(proof.mlDsa87) },
      verifier,
    );
  } catch {
    return false;
  }
}
