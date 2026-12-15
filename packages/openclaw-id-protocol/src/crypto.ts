import { concatBytes, hexToBytes, toBytes, utf8, type Bytes } from "./bytes.js";

export type SignatureAlgorithm = "ed25519";

export type StatementSigner = {
  readonly publicKey: Bytes;
  sign(message: Uint8Array): Promise<Bytes>;
};

const ED25519_PKCS8_PREFIX = hexToBytes("302e020100300506032b657004220420");

function subtle(): SubtleCrypto {
  return globalThis.crypto.subtle;
}

export async function sha256(data: Uint8Array): Promise<Bytes> {
  return new Uint8Array(await subtle().digest("SHA-256", toBytes(data)));
}

export async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Bytes> {
  const hmacKey = await subtle().importKey(
    "raw",
    toBytes(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await subtle().sign("HMAC", hmacKey, toBytes(data)));
}

export async function hkdfSha256(
  ikm: Uint8Array,
  salt: string,
  info: string,
  length: number,
): Promise<Bytes> {
  const key = await subtle().importKey("raw", toBytes(ikm), "HKDF", false, ["deriveBits"]);
  const bits = await subtle().deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: utf8(salt), info: utf8(info) },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

export function randomBytes(length: number): Bytes {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

async function signerFromKeyPair(
  privateKey: CryptoKey,
  publicKey: CryptoKey,
): Promise<StatementSigner> {
  const raw = new Uint8Array(await subtle().exportKey("raw", publicKey));
  return {
    publicKey: raw,
    async sign(message) {
      return new Uint8Array(await subtle().sign("Ed25519", privateKey, toBytes(message)));
    },
  };
}

export async function ed25519SignerFromSeed(seed: Uint8Array): Promise<StatementSigner> {
  if (seed.length !== 32) {
    throw new Error("Ed25519 seed must be 32 bytes");
  }
  const pkcs8 = concatBytes(ED25519_PKCS8_PREFIX, seed);
  const exportable = await subtle().importKey("pkcs8", pkcs8, "Ed25519", true, ["sign"]);
  const jwk = await subtle().exportKey("jwk", exportable);
  const publicKey = await subtle().importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: jwk.x, ext: true },
    "Ed25519",
    true,
    ["verify"],
  );
  const privateKey = await subtle().importKey("pkcs8", pkcs8, "Ed25519", false, ["sign"]);
  pkcs8.fill(0);
  return signerFromKeyPair(privateKey, publicKey);
}

export async function generateEd25519Signer(): Promise<StatementSigner> {
  // SAFETY: WebCrypto returns a CryptoKeyPair for asymmetric algorithms such as Ed25519.
  const pair = (await subtle().generateKey("Ed25519", false, ["sign", "verify"])) as {
    privateKey: CryptoKey;
    publicKey: CryptoKey;
  };
  return signerFromKeyPair(pair.privateKey, pair.publicKey);
}

export async function verifyEd25519(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  if (publicKey.length !== 32 || signature.length !== 64) {
    return false;
  }
  try {
    const key = await subtle().importKey("raw", toBytes(publicKey), "Ed25519", false, ["verify"]);
    return await subtle().verify("Ed25519", key, toBytes(signature), toBytes(message));
  } catch {
    return false;
  }
}
