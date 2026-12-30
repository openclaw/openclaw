import { base64urlToBytes, bytesToBase64url, concatBytes, utf8, type Bytes } from "../bytes.js";
import { canonicalize } from "../jcs.js";
import {
  browserDeviceSigningBytes,
  mlDsa87PublicKey,
  nativeMlDsa87,
  verifyBrowserDeviceProof,
  type BrowserDeviceContext,
  type BrowserDeviceKeys,
  type MlDsa87Verifier,
} from "./browser-device.js";
import {
  recoveryContext,
  withClientRecoverySeed,
  type ClientRecoveryContext,
} from "./recovery-kit.js";
import {
  clientRecoveryEnrollmentForRequest,
  type ClientRecoveryRequest,
} from "./recovery-request.js";

export type ClientRecoveryEnrollment = Readonly<
  ClientRecoveryContext & {
    recoveryKey: string;
    challenge: string;
    requestDigest: string;
  }
>;

export type RecoveryMlDsa87Provider = {
  derive(seed: Bytes): Promise<{ publicKey: Bytes; sign(message: Bytes): Promise<Bytes> }>;
};

function supportsSeedImport(subtle: SubtleCrypto): subtle is SubtleCrypto & {
  importKey(
    format: "raw-seed",
    data: Bytes,
    name: "ML-DSA-87",
    extractable: false,
    usages: ["sign"],
  ): Promise<CryptoKey>;
  getPublicKey(key: CryptoKey, usages: ["verify"]): Promise<CryptoKey>;
} {
  return "getPublicKey" in subtle && typeof subtle.getPublicKey === "function";
}

export const nativeRecoveryMlDsa87: RecoveryMlDsa87Provider = {
  async derive(seed) {
    const subtle = crypto.subtle;
    if (!supportsSeedImport(subtle)) {
      throw new Error("ML-DSA-87 public key derivation unavailable");
    }
    const key = await subtle.importKey("raw-seed", seed, "ML-DSA-87", false, ["sign"]);
    const publicKey = await subtle.getPublicKey(key, ["verify"]);
    return {
      publicKey: await mlDsa87PublicKey(publicKey),
      sign: (message) => nativeMlDsa87.sign(key, message),
    };
  },
};

function publicKeyText(key: Bytes) {
  if (key.length !== 2592) {
    throw new Error("Invalid recovery key");
  }
  return bytesToBase64url(key);
}

export function clientRecoveryPublicKey(
  kit: string,
  expected: ClientRecoveryContext,
  provider: RecoveryMlDsa87Provider,
) {
  return withClientRecoverySeed(kit, expected, async (seed) =>
    publicKeyText((await provider.derive(seed)).publicKey),
  );
}

function enrollment(expected: ClientRecoveryEnrollment, keys: BrowserDeviceKeys) {
  const identity = recoveryContext(expected);
  const { recoveryKey, challenge, requestDigest } = expected;
  if (
    Object.keys(expected).length !== 8 ||
    typeof recoveryKey !== "string" ||
    recoveryKey.length !== 3456 ||
    recoveryKey === keys.mlDsa87 ||
    [challenge, requestDigest].some(
      (value) =>
        typeof value !== "string" || value.length !== 43 || base64urlToBytes(value).length !== 32,
    )
  ) {
    throw new Error("Invalid client recovery enrollment");
  }
  const publicKey = base64urlToBytes(recoveryKey);
  const context = approvalContext(expected);
  const message = concatBytes(
    utf8("openclaw/client-recovery/enroll/v2\0"),
    browserDeviceSigningBytes(keys, context),
  );
  return { context, message, publicKey, identity, recoveryKey };
}

export async function proveClientRecoveryEnrollment(
  kit: string,
  expected: ClientRecoveryEnrollment,
  device: {
    keys: BrowserDeviceKeys;
    sign(context: BrowserDeviceContext): Promise<{ ed25519: string; mlDsa87: string }>;
  },
  provider: RecoveryMlDsa87Provider,
) {
  const { context, message, identity, recoveryKey } = enrollment(expected, device.keys);
  const recovery = await withClientRecoverySeed(kit, identity, async (seed) => {
    const signer = await provider.derive(seed);
    if (publicKeyText(signer.publicKey) !== recoveryKey) {
      throw new Error("Kit does not match registered recovery key");
    }
    const signature = await signer.sign(message);
    if (signature.length !== 4627) {
      throw new Error("Invalid recovery signature");
    }
    return bytesToBase64url(signature);
  });
  return { recovery, device: await device.sign(context) };
}

export async function verifyClientRecoveryEnrollment(
  expected: ClientRecoveryEnrollment,
  keys: BrowserDeviceKeys,
  proof: unknown,
  verifier: MlDsa87Verifier,
): Promise<boolean> {
  try {
    if (
      !proof ||
      typeof proof !== "object" ||
      Object.keys(proof).length !== 2 ||
      !Object.hasOwn(proof, "device") ||
      !Object.hasOwn(proof, "recovery") ||
      !("device" in proof) ||
      !("recovery" in proof) ||
      typeof proof.recovery !== "string" ||
      proof.recovery.length !== 6170
    ) {
      return false;
    }
    const { context, message, publicKey } = enrollment(expected, keys);
    const signature = base64urlToBytes(proof.recovery);
    return (
      (await verifyBrowserDeviceProof(keys, context, proof.device, verifier)) &&
      (await verifier.verify(publicKey, message, signature))
    );
  } catch {
    return false;
  }
}

function approvalContext(expected: ClientRecoveryEnrollment): BrowserDeviceContext {
  const { clawId, generation, role, accountId, rootPin, recoveryKey, challenge, requestDigest } =
    expected;
  return {
    clawId,
    generation,
    role,
    purpose: "enroll",
    payload: utf8(
      canonicalize({
        kind: "client-recovery-enrollment",
        profile: "ML-DSA-87",
        accountId,
        rootPin,
        recoveryKey,
        challenge,
        requestDigest,
      }),
    ),
  };
}

export async function proveDeviceEnrollment(
  request: ClientRecoveryRequest,
  signer: Parameters<typeof proveClientRecoveryEnrollment>[2],
) {
  if (request.method !== "approval" || canonicalize(request.keys) !== canonicalize(signer.keys)) {
    throw new Error("Unexpected enrollment method or device");
  }
  const expected = await clientRecoveryEnrollmentForRequest(request);
  return { device: await signer.sign(approvalContext(expected)) };
}

export async function verifyDeviceEnrollment(
  request: ClientRecoveryRequest,
  proof: unknown,
  verifier: MlDsa87Verifier,
): Promise<boolean> {
  try {
    if (
      request.method !== "approval" ||
      !proof ||
      typeof proof !== "object" ||
      Object.keys(proof).length !== 1 ||
      !Object.hasOwn(proof, "device") ||
      !("device" in proof)
    ) {
      return false;
    }
    const expected = await clientRecoveryEnrollmentForRequest(request);
    return await verifyBrowserDeviceProof(
      request.keys,
      approvalContext(expected),
      proof.device,
      verifier,
    );
  } catch {
    return false;
  }
}
