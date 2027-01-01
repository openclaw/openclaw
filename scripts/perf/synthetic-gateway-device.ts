import { createHash, generateKeyPairSync } from "node:crypto";
import { publicKeyRawBase64UrlFromEd25519Pem } from "../../src/infra/ed25519-signature.ts";

export function createSyntheticDevice() {
  const keys = generateKeyPairSync("ed25519");
  const publicKey = publicKeyRawBase64UrlFromEd25519Pem(
    keys.publicKey.export({ type: "spki", format: "pem" }),
  );
  return {
    id: createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex"),
    publicKey,
    privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}
