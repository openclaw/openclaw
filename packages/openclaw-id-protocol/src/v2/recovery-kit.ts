import { base64urlToBytes, bytesToBase64url, utf8, type Bytes } from "../bytes.js";
import { hkdfSha256, randomBytes, sha256 } from "../crypto.js";
import { canonicalize } from "../jcs.js";

export type ClientRecoveryContext = {
  role: "owner" | "member";
  clawId: string;
  generation: string;
  rootPin: string;
  accountId: string;
};

const DOMAIN = "openclaw/client-recovery/v2";
const SECRET_BYTES = 32;

export function kitIdentity({
  accountId,
  clawId,
  generation,
}: Pick<ClientRecoveryContext, "accountId" | "clawId" | "generation">) {
  if (
    [accountId, clawId, generation].some(
      (field) => typeof field !== "string" || !field.trim() || field.length > 256,
    )
  ) {
    throw new Error("Invalid kit identity");
  }
  return { accountId, clawId, generation };
}

export function recoveryContext({
  role,
  clawId,
  generation,
  rootPin,
  accountId,
}: ClientRecoveryContext) {
  if (
    (role !== "owner" && role !== "member") ||
    typeof rootPin !== "string" ||
    !rootPin.trim() ||
    rootPin.length > 256
  ) {
    throw new Error("Invalid client recovery context");
  }
  return {
    v: 2,
    kind: "client-recovery",
    role,
    rootPin,
    ...kitIdentity({ clawId, generation, accountId }),
  };
}

export async function encodeKitArtifact(
  context: ReturnType<typeof recoveryContext>,
  secret: Uint8Array,
) {
  const body = { ...context, secret: bytesToBase64url(secret) };
  const checksum = bytesToBase64url(await sha256(utf8(canonicalize(body))));
  return canonicalize({ ...body, checksum });
}

export async function issueClientRecoveryKit(context: ClientRecoveryContext): Promise<string> {
  const identity = recoveryContext(context);
  const secret = randomBytes(SECRET_BYTES);
  try {
    return await encodeKitArtifact(identity, secret);
  } finally {
    secret.fill(0);
  }
}

export async function withKitSecret<T>(
  text: string,
  expected: ClientRecoveryContext,
  consume: (secret: Bytes, identity: ReturnType<typeof recoveryContext>) => Promise<T>,
): Promise<T> {
  const identity = recoveryContext(expected);
  if (typeof text !== "string" || text.length > 8192) {
    throw new Error("Invalid client recovery kit");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("Invalid client recovery kit");
  }
  if (
    !value ||
    typeof value !== "object" ||
    !("secret" in value) ||
    typeof value.secret !== "string"
  ) {
    throw new Error("Invalid client recovery kit");
  }
  const secret = base64urlToBytes(value.secret);
  try {
    if (secret.length !== SECRET_BYTES || text !== (await encodeKitArtifact(identity, secret))) {
      throw new Error("Invalid client recovery kit");
    }
    return await consume(secret, identity);
  } finally {
    secret.fill(0);
  }
}

export async function withClientRecoverySeed<T>(
  text: string,
  expected: ClientRecoveryContext,
  consume: (seed: Bytes) => Promise<T>,
): Promise<T> {
  return withKitSecret(text, expected, async (secret, identity) => {
    const seed = await hkdfSha256(secret, DOMAIN, canonicalize(identity), SECRET_BYTES);
    try {
      return await consume(seed);
    } finally {
      seed.fill(0);
    }
  });
}
