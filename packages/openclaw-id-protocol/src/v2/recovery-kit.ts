import {
  base64urlToBytes,
  bytesToBase64url,
  bytesToCrockford,
  concatBytes,
  crockfordToBytes,
  equalBytes,
  utf8,
  type Bytes,
} from "../bytes.js";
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
const MAX_TEXT = 8192;
const CODE_CHECKSUM_BYTES = 3;
const CODE_PREFIX = { owner: "OCK2", member: "OCM2" } as const;
// 32 secret bytes and a 3-byte checksum are exactly 56 Crockford characters.
const CODE_CHARS = ((SECRET_BYTES + CODE_CHECKSUM_BYTES) * 8) / 5;
const CROCKFORD_CHAR = "[0-9A-TV-Z]";
const CODE = new RegExp(
  `\\bOC([KM])2((?:[\\s-]*${CROCKFORD_CHAR}){${CODE_CHARS}})(?![0-9A-Z])`,
  "gi",
);
const LEGACY_KIND = /"kind"\s*:\s*"client-recovery"/;
const CODE_START = /\bOC[KM]2/i;
const V1_CODE = new RegExp(`\\bOC[KM]1(?:[\\s-]*${CROCKFORD_CHAR}){31}(?![0-9A-Z])`, "i");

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
    return await encodeKitCode(identity.role, secret);
  } finally {
    secret.fill(0);
  }
}

async function codeChecksum(role: "owner" | "member", secret: Uint8Array) {
  const domain = utf8(`openclaw/client-recovery-code/v2\0${CODE_PREFIX[role]}`);
  return (await sha256(concatBytes(domain, secret))).slice(0, CODE_CHECKSUM_BYTES);
}

export async function encodeKitCode(role: "owner" | "member", secret: Uint8Array) {
  const payload = bytesToCrockford(concatBytes(secret, await codeChecksum(role, secret)));
  return [CODE_PREFIX[role], ...(payload.match(/.{4}/g) ?? [])].join("-");
}

function findKitCode(text: string) {
  const codes = new Map<string, { role: "owner" | "member"; payload: string }>();
  for (const [, letter = "", grouped = ""] of text.matchAll(CODE)) {
    const role = letter.toUpperCase() === "K" ? "owner" : "member";
    const payload = grouped.replace(/[\s-]/g, "");
    const canonical = payload.toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1");
    codes.set(`${role}:${canonical}`, { role, payload });
  }
  if (codes.size > 1 || (codes.size === 1 && (LEGACY_KIND.test(text) || V1_CODE.test(text)))) {
    throw new Error("More than one recovery code was pasted. Paste only the kit for this claw.");
  }
  return codes.values().next().value;
}

/**
 * Reads the secret from a recovery code, alone or inside a kit document, or from a legacy JSON
 * artifact. Only the code's typo checksum is checked here; callers bind the secret to their
 * trusted context.
 */
async function readKitSecret(
  text: string,
): Promise<{ role: "owner" | "member"; secret: Bytes; artifact: string | null }> {
  if (typeof text !== "string" || text.length > MAX_TEXT) {
    throw new Error("Invalid client recovery kit");
  }
  const code = findKitCode(text);
  if (code) {
    const payload = crockfordToBytes(code.payload, SECRET_BYTES + CODE_CHECKSUM_BYTES);
    const secret = payload.slice(0, SECRET_BYTES);
    const valid = equalBytes(payload.slice(SECRET_BYTES), await codeChecksum(code.role, secret));
    payload.fill(0);
    if (!valid) {
      secret.fill(0);
      throw new Error("The recovery code has a typo. Check it and try again.");
    }
    return { role: code.role, secret, artifact: null };
  }
  const artifact = text.trim();
  if (!artifact.startsWith("{") && CODE_START.test(artifact)) {
    throw new Error("The recovery code is incomplete or has a typo. Check it and try again.");
  }
  if (V1_CODE.test(artifact)) {
    throw new Error(
      "This is an older OpenClaw ID recovery code (OCK1 or OCM1). Use the recovery kit created when this claw switched to the current version.",
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(artifact);
  } catch {
    throw new Error("Invalid client recovery kit");
  }
  if (!value || typeof value !== "object" || !("secret" in value) || !("role" in value)) {
    throw new Error("Invalid client recovery kit");
  }
  const { role, secret } = value;
  if ((role !== "owner" && role !== "member") || typeof secret !== "string") {
    throw new Error("Invalid client recovery kit");
  }
  return { role, secret: base64urlToBytes(secret), artifact };
}

export type ClientRecoveryKitDocument = {
  code: string;
  hostname: string;
  accountId: string;
  clawId: string;
  createdAt: Date;
  account?: string | null;
  kitId?: string | null;
};

/** Formats the human-readable kit file and print view around an issued recovery code. */
export function clientRecoveryKitLines(kit: ClientRecoveryKitDocument): string[] {
  const role = findKitCode(kit.code)?.role;
  if (!role) {
    throw new Error("Invalid client recovery kit");
  }
  return [
    "OpenClaw Recovery Kit",
    "",
    `Recovery code: ${kit.code}`,
    ...(kit.kitId ? [`Recovery kit ID: ${kit.kitId}`] : []),
    ...(kit.account ? [`${role === "owner" ? "Owner" : "Member"}: ${kit.account}`] : []),
    `Claw: https://${kit.hostname}`,
    `Created: ${kit.createdAt.toISOString().slice(0, 10)}`,
    `Account ID: ${kit.accountId}`,
    `Claw ID: ${kit.clawId}`,
    "",
    "Anyone with this recovery code can use your access to this claw. Never share it or read it to anyone.",
  ];
}

/** Reads the account and claw a kit file names, for routing sign-in before the kit is checked. */
export function clientRecoveryKitSubject(text: string) {
  const trimmed = typeof text === "string" ? text.slice(0, MAX_TEXT).trim() : "";
  let subject: { accountId?: unknown; clawId?: unknown } = {
    accountId: /^Account ID: (\S+)$/m.exec(trimmed)?.[1],
    clawId: /^Claw ID: (\S+)$/m.exec(trimmed)?.[1],
  };
  if (trimmed.startsWith("{")) {
    try {
      const value: unknown = JSON.parse(trimmed);
      subject = value && typeof value === "object" ? value : {};
    } catch {
      return null;
    }
  }
  const { accountId, clawId } = subject;
  const valid = (field: unknown): field is string =>
    typeof field === "string" && Boolean(field.trim()) && field.length <= 256;
  return valid(accountId) && valid(clawId) ? { accountId, clawId } : null;
}

/**
 * Returns the role of a recovery code after checking its typo checksum, or the role a legacy
 * JSON artifact declares. Neither proves the kit matches a claw.
 */
export async function clientRecoveryKitRole(text: string): Promise<"owner" | "member"> {
  const { role, secret } = await readKitSecret(text);
  secret.fill(0);
  return role;
}

export async function withKitSecret<T>(
  text: string,
  expected: ClientRecoveryContext,
  consume: (secret: Bytes, identity: ReturnType<typeof recoveryContext>) => Promise<T>,
): Promise<T> {
  const identity = recoveryContext(expected);
  const kit = await readKitSecret(text);
  try {
    if (kit.role !== identity.role) {
      throw new Error(
        identity.role === "owner"
          ? "This is a member recovery kit. Use the owner recovery kit for this claw."
          : "This is an owner recovery kit. Use your member recovery kit for this claw.",
      );
    }
    if (
      kit.secret.length !== SECRET_BYTES ||
      (kit.artifact !== null && kit.artifact !== (await encodeKitArtifact(identity, kit.secret)))
    ) {
      throw new Error("Invalid client recovery kit");
    }
    return await consume(kit.secret, identity);
  } finally {
    kit.secret.fill(0);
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
