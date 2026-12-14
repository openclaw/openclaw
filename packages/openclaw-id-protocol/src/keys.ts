import { bytesToCrockford, bytesToHex, hexToBytes, type Bytes } from "./bytes.js";
import { sha256 } from "./crypto.js";

export type Ed25519PublicKey = `ed25519:${string}`;
export type IrohEndpointKey = `iroh:${string}`;
export type KeyFingerprint = `fp:${string}`;
export type PublicKeyText = Ed25519PublicKey | IrohEndpointKey;

const ED25519_RE = /^ed25519:[0-9a-f]{64}$/;
const IROH_RE = /^iroh:[0-9a-f]{64}$/;
const FP_RE = /^fp:[0-9a-f]{64}$/;
const CLAW_ID_RE = /^[0-9a-f]{32}$/;
const HEX32_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[0-9a-f]{32}$/;

export function isEd25519PublicKey(value: unknown): value is Ed25519PublicKey {
  return typeof value === "string" && ED25519_RE.test(value);
}

export function isIrohEndpointKey(value: unknown): value is IrohEndpointKey {
  return typeof value === "string" && IROH_RE.test(value);
}

export function isKeyFingerprint(value: unknown): value is KeyFingerprint {
  return typeof value === "string" && FP_RE.test(value);
}

export function isClawId(value: unknown): value is string {
  return typeof value === "string" && CLAW_ID_RE.test(value);
}

export function isRandomId(value: unknown): value is string {
  return typeof value === "string" && ID_RE.test(value);
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && HEX32_RE.test(value);
}

export function rawPublicKey(key: PublicKeyText): Bytes {
  if (!isEd25519PublicKey(key) && !isIrohEndpointKey(key)) {
    throw new Error("malformed public key");
  }
  return hexToBytes(key.slice(key.indexOf(":") + 1));
}

export function formatEd25519PublicKey(raw: Uint8Array): Ed25519PublicKey {
  if (raw.length !== 32) {
    throw new Error("Ed25519 public key must be 32 bytes");
  }
  return `ed25519:${bytesToHex(raw)}`;
}

export function formatIrohEndpointKey(raw: Uint8Array): IrohEndpointKey {
  if (raw.length !== 32) {
    throw new Error("iroh endpoint id must be 32 bytes");
  }
  return `iroh:${bytesToHex(raw)}`;
}

export async function fingerprint(key: PublicKeyText): Promise<KeyFingerprint> {
  return `fp:${bytesToHex(await sha256(rawPublicKey(key)))}`;
}

export function displayFingerprint(fp: KeyFingerprint): string {
  if (!isKeyFingerprint(fp)) {
    throw new Error("malformed fingerprint");
  }
  const text = bytesToCrockford(hexToBytes(fp.slice(3, 3 + 26))).slice(0, 20);
  return [0, 5, 10, 15].map((start) => text.slice(start, start + 5)).join("-");
}
