// A detached signature keeps the suggested email in the OIDC login_hint field. The issuer
// resolves this request_uri using its own enrolled Gateway key, never a key from the link.
import {
  bytesToBase64url,
  utf8,
  type InviteCapBody,
  type StatementSigner,
} from "../../../packages/openclaw-id-protocol/src/index.js";

export async function signInviteRequest(
  cap: InviteCapBody,
  issuer: string,
  signer: StatementSigner,
): Promise<string> {
  if (cap.audience.kind !== "email") {
    throw new Error("An email invitation is required.");
  }
  const reference = `urn:openclaw:invite:${cap.claw_id}:${cap.invite_id}:${cap.created_at}:${cap.expires_at}`;
  const message = JSON.stringify([
    "openclaw-id/invite-sign-in/v1",
    issuer.replace(/\/+$/, ""),
    reference,
    cap.audience.value.trim().toLowerCase(),
  ]);
  return `${reference}.${bytesToBase64url(await signer.sign(utf8(message)))}`;
}
