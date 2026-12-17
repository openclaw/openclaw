import {
  base64urlToBytes,
  bytesToBase64url,
  bytesToHex,
  concatBytes,
  equalBytes,
  hexToBytes,
  utf8,
  type Bytes,
} from "./bytes.js";
import { hkdfSha256, hmacSha256, randomBytes, sha256 } from "./crypto.js";
import { canonicalize } from "./jcs.js";
import {
  isKeyFingerprint,
  isRandomId,
  type Ed25519PublicKey,
  type IrohEndpointKey,
  type KeyFingerprint,
} from "./keys.js";
import type { InviteCapBody, SignedStatement, UnixSeconds } from "./statements/types.js";
import {
  failure,
  verifyInviteRedemptionSignature,
  type VerifyResult,
} from "./statements/verify.js";

export const INVITE_SECRET_BYTES = 32;
export const PENDING_REDEMPTION_TTL_SECONDS = 7 * 86400;
export const MAX_INVITE_LIFETIME_SECONDS = 7 * 86400;

const PROOF_DOMAIN = "openclaw/invite-proof/v1\0";

export type InviteLink = { invite_id: string; secret: Bytes; root_fp: KeyFingerprint };

export function generateInviteSecret(): { invite_id: string; secret: Bytes } {
  return { invite_id: bytesToHex(randomBytes(16)), secret: randomBytes(INVITE_SECRET_BYTES) };
}

export async function deriveInviteProofKey(secret: Uint8Array): Promise<Bytes> {
  return hkdfSha256(secret, "openclaw/invite/v1", "proof-key", 32);
}

export async function inviteSecretHash(proofKey: Uint8Array): Promise<string> {
  return bytesToHex(await sha256(proofKey));
}

export function buildInviteLink(host: string, link: InviteLink): string {
  return `https://${host}/join#i=${link.invite_id}.${bytesToBase64url(link.secret)}&r=${link.root_fp.slice(3)}`;
}

export function parseInviteFragment(fragment: string): InviteLink | null {
  const params = new URLSearchParams(fragment.replace(/^#/, ""));
  const [inviteId, secretText] = (params.get("i") ?? "").split(".");
  const rootFp = `fp:${params.get("r") ?? ""}`;
  if (!isRandomId(inviteId) || !secretText || !isKeyFingerprint(rootFp)) {
    return null;
  }
  try {
    const secret = base64urlToBytes(secretText);
    return secret.length === INVITE_SECRET_BYTES
      ? { invite_id: inviteId, secret, root_fp: rootFp }
      : null;
  } catch {
    return null;
  }
}

export type RedemptionProofParts = {
  claw_id: string;
  invite_id: string;
  account_id: string;
  device_pub: Ed25519PublicKey;
  peer_key: IrohEndpointKey;
};

export async function computeRedemptionProof(
  proofKey: Uint8Array,
  parts: RedemptionProofParts,
): Promise<string> {
  return bytesToHex(
    await hmacSha256(proofKey, concatBytes(utf8(PROOF_DOMAIN), utf8(canonicalize(parts)))),
  );
}

export type AssertedIdentity = { account_id: string; email: string | null };

export async function verifyRedemptionEnvelope<T extends "InviteRedemption" | "NodeRedemption">(
  signed: VerifyResult<T>,
  invite: { claw_id: string; invite_id: string; expires_at: UnixSeconds; secret_hash: string },
  proofKey: Uint8Array,
  expectedProof: () => Promise<string>,
  proofMismatchDetail: string,
  now: UnixSeconds,
): Promise<VerifyResult<T>> {
  if (!signed.ok) {
    return signed;
  }
  const body = signed.statement.body;
  if (body.claw_id !== invite.claw_id || body.invite_id !== invite.invite_id) {
    return failure("wrong_claw", "redemption is for another claw or invite");
  }
  if (invite.expires_at <= now) {
    return failure("expired", "invite expired");
  }
  if ((await inviteSecretHash(proofKey)) !== invite.secret_hash) {
    return failure("bad_proof", "stored proof key does not match the invite");
  }
  if (!equalBytes(hexToBytes(await expectedProof()), hexToBytes(body.proof))) {
    return failure("bad_proof", proofMismatchDetail);
  }
  return signed;
}

export async function verifyInviteRedemption(
  redemption: SignedStatement<"InviteRedemption">,
  invite: InviteCapBody,
  proofKey: Uint8Array,
  identity: AssertedIdentity,
  now: UnixSeconds,
): Promise<VerifyResult<"InviteRedemption">> {
  const body = redemption.body;
  const verified = await verifyRedemptionEnvelope(
    await verifyInviteRedemptionSignature(redemption),
    invite,
    proofKey,
    () =>
      computeRedemptionProof(proofKey, {
        claw_id: body.claw_id,
        invite_id: body.invite_id,
        account_id: body.account_id,
        device_pub: body.device_pub,
        peer_key: body.peer_key,
      }),
    "redemption proof does not verify",
    now,
  );
  if (!verified.ok) {
    return verified;
  }
  const audience = invite.audience;
  const matches =
    identity.account_id === body.account_id &&
    (audience.kind === "account_id"
      ? audience.value === identity.account_id
      : audience.value === identity.email);
  if (!matches) {
    return failure("audience_mismatch", "redeeming account is not the invite audience");
  }
  return verified;
}
