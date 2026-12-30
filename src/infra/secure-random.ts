import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";

export function generateSecureUuid(): string {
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
