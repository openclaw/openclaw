import { toBytes, type Bytes } from "../bytes.js";
import { randomBytes } from "../crypto.js";
import type { MlDsa87Provider } from "./browser-device.js";

type SoftwareMlDsa87 = {
  keygen(): { publicKey: Uint8Array; secretKey: Bytes };
  sign(message: Bytes, secretKey: Bytes): Uint8Array;
  verify(signature: Bytes, message: Bytes, publicKey: Bytes): boolean;
};

type SoftwareHandle = Readonly<{ wrappingKey: CryptoKey; iv: Bytes; ciphertext: ArrayBuffer }>;

export function softwareMlDsa87(algorithm: SoftwareMlDsa87): MlDsa87Provider<SoftwareHandle> {
  return {
    async generate() {
      const wrappingKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
      ]);
      const iv = randomBytes(12);
      const { publicKey, secretKey } = algorithm.keygen();
      try {
        if (publicKey.length !== 2592 || secretKey.length !== 4896) {
          throw new Error("Expected ML-DSA-87 keys");
        }
        const ciphertext = await crypto.subtle.encrypt(
          { name: "AES-GCM", iv },
          wrappingKey,
          secretKey,
        );
        return { publicKey: toBytes(publicKey), handle: { wrappingKey, iv, ciphertext } };
      } finally {
        secretKey.fill(0);
      }
    },
    async sign({ wrappingKey, iv, ciphertext }, message) {
      const secretKey = new Uint8Array(
        await crypto.subtle.decrypt({ name: "AES-GCM", iv }, wrappingKey, ciphertext),
      );
      try {
        return toBytes(algorithm.sign(message, secretKey));
      } finally {
        secretKey.fill(0);
      }
    },
    async verify(publicKey, message, signature) {
      return algorithm.verify(signature, message, publicKey);
    },
  };
}
