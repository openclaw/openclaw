import { base64urlToBytes, bytesToBase64url, utf8, type Bytes } from "../bytes.js";
import { hkdfSha256, randomBytes, sha256 } from "../crypto.js";
import { canonicalize, type JsonValue } from "../jcs.js";
import type { MlDsa87Verifier } from "./browser-device.js";
import type { RecoveryMlDsa87Provider } from "./recovery-enrollment.js";
import {
  encodeKitArtifact,
  kitIdentity,
  recoveryContext,
  withKitSecret,
  type ClientRecoveryContext,
} from "./recovery-kit.js";

type OwnerIdentity = Pick<ClientRecoveryContext, "accountId" | "clawId" | "generation">;
export type OwnerContext = OwnerIdentity & { role: "owner"; rootPin: string };
export type OwnershipChallenge = OwnerContext & {
  ownerKeyId: string;
  keyRevision: number;
  bindingDigest: string;
  audience: string;
  challenge: string;
} & (
    | {
        intent:
          | "prove-ownership"
          | "unlink-lost-host"
          | "establish-binding"
          | "accept-reset"
          | "accept-signing-keys";
      }
    | { intent: "upgrade-signing-keys"; successorDigest: string }
  );

const PROFILE = "ML-DSA-87";

export function digest(value: string) {
  if (typeof value !== "string" || value.length !== 43 || base64urlToBytes(value).length !== 32) {
    throw new Error("Expected a 32-byte commitment or challenge");
  }
  return value;
}

async function commitment(domain: string, value: JsonValue) {
  return bytesToBase64url(await sha256(utf8(`openclaw/${domain}/v2\0${canonicalize(value)}`)));
}

export function validateSigningKey(publicKey: string) {
  if (
    typeof publicKey !== "string" ||
    publicKey.length !== 3456 ||
    base64urlToBytes(publicKey).length !== 2592
  ) {
    throw new Error("Invalid signing public key");
  }
}

export function signingKeyId(
  purpose: "ownership" | "client-recovery" | "gateway",
  publicKey: string,
) {
  validateSigningKey(publicKey);
  return commitment("key-id", { profile: PROFILE, purpose, publicKey });
}

export function kitKeyId(purpose: "ownership" | "client-recovery", publicKey: string) {
  if (purpose !== "ownership" && purpose !== "client-recovery") {
    throw new Error("Invalid kit key purpose");
  }
  return signingKeyId(purpose, publicKey);
}

export function initialTrustPin(identity: OwnerIdentity, ownerKeyId: string, gatewayKeyId: string) {
  return commitment("initial-trust", {
    ...kitIdentity(identity),
    ownerKeyId: digest(ownerKeyId),
    gatewayKeyId: digest(gatewayKeyId),
  });
}

function revision(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Invalid owner key revision");
  }
  return value;
}

async function deriveOwner(
  secret: Bytes,
  identity: OwnerIdentity,
  keyRevision: number,
  provider: RecoveryMlDsa87Provider,
) {
  const info = canonicalize({
    ...kitIdentity(identity),
    profile: PROFILE,
    keyRevision: revision(keyRevision),
  });
  const seed = await hkdfSha256(secret, "openclaw/ownership/v2", info, 32);
  try {
    const signer = await provider.derive(seed);
    const publicKey = bytesToBase64url(signer.publicKey);
    return { signer, publicKey, ownerKeyId: await kitKeyId("ownership", publicKey) };
  } finally {
    seed.fill(0);
  }
}

export async function issueOwnerKit(
  identity: OwnerIdentity,
  initialGatewayKeyId: string,
  provider: RecoveryMlDsa87Provider,
) {
  const subject = kitIdentity(identity);
  const secret = randomBytes(32);
  try {
    const { publicKey, ownerKeyId } = await deriveOwner(secret, subject, 0, provider);
    const rootPin = await initialTrustPin(subject, ownerKeyId, initialGatewayKeyId);
    const context: OwnerContext = { ...subject, role: "owner", rootPin };
    const kit = await encodeKitArtifact(recoveryContext(context), secret);
    return { kit, context, publicKey, ownerKeyId };
  } finally {
    secret.fill(0);
  }
}

function ownerContext(expected: OwnerContext): OwnerContext {
  if (expected.role !== "owner") {
    throw new Error("Expected an owner kit");
  }
  return { ...kitIdentity(expected), role: "owner", rootPin: digest(expected.rootPin) };
}

export function ownerPublicKey(
  kit: string,
  expected: OwnerContext,
  keyRevision: number,
  provider: RecoveryMlDsa87Provider,
) {
  const context = ownerContext(expected);
  return withKitSecret(
    kit,
    context,
    async (secret) => (await deriveOwner(secret, context, keyRevision, provider)).publicKey,
  );
}

function ownershipStatement(expected: OwnershipChallenge) {
  const context = ownerContext(expected);
  const { audience, intent, keyRevision, ownerKeyId, bindingDigest, challenge } = expected;
  const upgrade = intent === "upgrade-signing-keys";
  if (
    (!upgrade &&
      intent !== "prove-ownership" &&
      intent !== "unlink-lost-host" &&
      intent !== "establish-binding" &&
      intent !== "accept-reset" &&
      intent !== "accept-signing-keys") ||
    typeof audience !== "string" ||
    !audience.trim() ||
    audience.length > 256
  ) {
    throw new Error("Invalid ownership challenge");
  }
  const statement = {
    ...context,
    audience,
    intent,
    keyRevision: revision(keyRevision),
    ownerKeyId: digest(ownerKeyId),
    bindingDigest: digest(bindingDigest),
    challenge: digest(challenge),
    ...(upgrade ? { successorDigest: digest(expected.successorDigest) } : {}),
  };
  if (
    Object.keys(expected).length !== Object.keys(statement).length ||
    Object.keys(statement).some((key) => !Object.hasOwn(expected, key))
  ) {
    throw new Error("Invalid ownership challenge fields");
  }
  const message = utf8(
    `openclaw/ownership-proof/v2\0${canonicalize({ v: 2, profile: PROFILE, ...statement })}`,
  );
  return { context, keyRevision, ownerKeyId, message };
}

export async function proveOwnership(
  kit: string,
  expected: OwnershipChallenge,
  provider: RecoveryMlDsa87Provider,
) {
  const { context, keyRevision, ownerKeyId, message } = ownershipStatement(expected);
  return withKitSecret(kit, context, async (secret) => {
    const owner = await deriveOwner(secret, context, keyRevision, provider);
    if (owner.ownerKeyId !== ownerKeyId) {
      throw new Error("Kit does not match registered owner key");
    }
    const signature = await owner.signer.sign(message);
    if (signature.length !== 4627) {
      throw new Error("Invalid ownership signature");
    }
    return bytesToBase64url(signature);
  });
}

export async function verifyOwnership(
  expected: OwnershipChallenge,
  registeredOwnerKey: string,
  signature: unknown,
  verifier: MlDsa87Verifier,
): Promise<boolean> {
  try {
    const { message, ownerKeyId } = ownershipStatement(expected);
    if (
      typeof signature !== "string" ||
      signature.length !== 6170 ||
      (await kitKeyId("ownership", registeredOwnerKey)) !== ownerKeyId
    ) {
      return false;
    }
    return await verifier.verify(
      base64urlToBytes(registeredOwnerKey),
      message,
      base64urlToBytes(signature),
    );
  } catch {
    return false;
  }
}
