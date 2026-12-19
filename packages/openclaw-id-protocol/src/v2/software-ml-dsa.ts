import { toBytes, type Bytes } from "../bytes.js";
import { randomBytes } from "../crypto.js";
import type { MlDsa87Provider } from "./browser-device.js";
import type { RecoveryMlDsa87Provider } from "./recovery-enrollment.js";

type SoftwareKeys = { publicKey: Uint8Array; secretKey: Bytes };

type SoftwareMlDsa87 = {
  keygen(): SoftwareKeys;
  sign(message: Bytes, secretKey: Bytes): Uint8Array;
  verify(signature: Bytes, message: Bytes, publicKey: Bytes): boolean;
};

type SoftwareHandle = Readonly<{ wrappingKey: CryptoKey; iv: Bytes; ciphertext: ArrayBuffer }>;

async function wrap({ publicKey, secretKey }: SoftwareKeys) {
  try {
    if (publicKey.length !== 2592 || secretKey.length !== 4896) {
      throw new Error("Expected ML-DSA-87 keys");
    }
    const wrappingKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const iv = randomBytes(12);
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, wrappingKey, secretKey);
    return { publicKey: toBytes(publicKey), handle: { wrappingKey, iv, ciphertext } };
  } finally {
    secretKey.fill(0);
  }
}

async function sign(
  algorithm: Pick<SoftwareMlDsa87, "sign">,
  { wrappingKey, iv, ciphertext }: SoftwareHandle,
  message: Bytes,
) {
  const secretKey = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv }, wrappingKey, ciphertext),
  );
  try {
    return toBytes(algorithm.sign(message, secretKey));
  } finally {
    secretKey.fill(0);
  }
}

export function softwareMlDsa87(algorithm: SoftwareMlDsa87): MlDsa87Provider<SoftwareHandle> {
  return {
    async generate() {
      return wrap(algorithm.keygen());
    },
    sign: (handle, message) => sign(algorithm, handle, message),
    async verify(publicKey, message, signature) {
      return algorithm.verify(signature, message, publicKey);
    },
  };
}

export function softwareRecoveryMlDsa87(algorithm: {
  keygen(seed: Bytes): SoftwareKeys;
  sign: SoftwareMlDsa87["sign"];
}): RecoveryMlDsa87Provider {
  return {
    async derive(seed) {
      if (seed.length !== 32) {
        throw new Error("Expected 32-byte ML-DSA-87 seed");
      }
      const { publicKey, handle } = await wrap(algorithm.keygen(seed));
      return { publicKey, sign: (message) => sign(algorithm, handle, message) };
    },
  };
}
