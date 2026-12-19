import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";

export function generateSecureUuid(): string {
  return randomUUID();
}

/**
 * Returns a UUIDv4 identifier minted on chain-id transitions. Used for
 * `SessionEntry.continuationChainId`: chain.id is minted on the 0->1
 * transition of `continuationChainCount` and stays stable for the lifetime
 * of the chain. Uses node:crypto.randomUUID() to match the upstream
 * openclaw parent-trace UUID-format convention (parent traces use v4 from
 * crypto stdlib; this keeps span attribute chain.id format-consistent with
 * trace-tooling expectations).
 */
export function generateChainId(): string {
  return randomUUID();
}

type SecureTokenOptions = {
  bytes?: number;
  redact: true;
  encoding?: "base64url" | "base64";
  prefix?: string;
};

export function generateSecureToken(options: SecureTokenOptions): string;
export function generateSecureToken(bytes?: number): string;
export function generateSecureToken(input: number | SecureTokenOptions = 16): string {
  const bytes = typeof input === "number" ? input : (input.bytes ?? 16);
  if (typeof input !== "number" && bytes < 16) {
    throw new RangeError("Redacted tokens require at least 16 bytes");
  }
  const encoded = randomBytes(bytes).toString(
    typeof input === "number" ? "base64url" : (input.encoding ?? "base64url"),
  );
  const token = (typeof input === "number" ? "" : (input.prefix ?? "")) + encoded;
  if (typeof input !== "number") {
    registerSecretValueForRedaction(token);
    registerSecretValueForRedaction(encoded);
  }
  return token;
}

export function generateSecureHex(bytes = 16): string {
  return randomBytes(bytes).toString("hex");
}

export function generateSecureFraction(): number {
  return randomBytes(4).readUInt32BE(0) / 0x1_0000_0000;
}

export function generateSecureInt(maxExclusive: number): number {
  return randomInt(maxExclusive);
}
