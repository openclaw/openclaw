import {
  base64urlToBytes,
  bytesToBase64url,
  bytesToHex,
  concatBytes,
  utf8,
  type Bytes,
} from "../bytes.js";
import { sha256, verifyEd25519, type StatementSigner } from "../crypto.js";
import { canonicalize } from "../jcs.js";
import {
  formatEd25519PublicKey,
  isEd25519PublicKey,
  rawPublicKey,
  type Ed25519PublicKey,
  type IrohEndpointKey,
} from "../keys.js";

export const DISCOVERY_SIGNATURE_HEADER = "openclaw-signature";
export const DISCOVERY_SIGNATURE_MAX_SKEW = 300;

const REQUEST_DOMAIN = "openclaw/discovery-request/v1\0";
const PEER_KEY_PROOF_DOMAIN = "openclaw/peer-key-proof/v1\0";

export type SignedRequestParts = { method: string; path: string; body: Uint8Array; ts: number };

export async function discoveryRequestSigningInput(parts: SignedRequestParts): Promise<Bytes> {
  const digest = bytesToHex(await sha256(parts.body));
  return concatBytes(
    utf8(REQUEST_DOMAIN),
    utf8(
      canonicalize({
        body_sha256: digest,
        method: parts.method.toUpperCase(),
        path: parts.path,
        ts: parts.ts,
      }),
    ),
  );
}

export async function signDiscoveryRequest(
  parts: SignedRequestParts,
  signer: StatementSigner,
): Promise<string> {
  const sig = await signer.sign(await discoveryRequestSigningInput(parts));
  return `keyid=${formatEd25519PublicKey(signer.publicKey)},ts=${parts.ts},sig=${bytesToBase64url(sig)}`;
}

/** Result of {@link verifyDiscoveryRequest}. */
export type RequestSignatureCheck =
  | { ok: true; keyid: Ed25519PublicKey }
  | { ok: false; code: "unauthorized"; detail: string };

export async function verifyDiscoveryRequest(
  parts: Omit<SignedRequestParts, "ts">,
  header: string | null,
  now: number,
): Promise<RequestSignatureCheck> {
  const match = /^keyid=(ed25519:[0-9a-f]{64}),ts=([0-9]{1,12}),sig=([A-Za-z0-9_-]{86})$/.exec(
    header ?? "",
  );
  if (!match) {
    return { ok: false, code: "unauthorized", detail: "missing or malformed signature header" };
  }
  const [, keyid = "", tsText = "", sigText = ""] = match;
  const ts = Number(tsText);
  if (!isEd25519PublicKey(keyid) || Math.abs(now - ts) > DISCOVERY_SIGNATURE_MAX_SKEW) {
    return { ok: false, code: "unauthorized", detail: "stale or invalid signature" };
  }
  const input = await discoveryRequestSigningInput({ ...parts, ts });
  let verified: boolean;
  try {
    verified = await verifyEd25519(rawPublicKey(keyid), input, base64urlToBytes(sigText));
  } catch {
    verified = false;
  }
  if (!verified) {
    return { ok: false, code: "unauthorized", detail: "signature does not verify" };
  }
  return { ok: true, keyid };
}

export type PeerKeyProofParts = {
  account_id: string;
  device_pub: Ed25519PublicKey;
  peer_key: IrohEndpointKey;
  ts: number;
};

export function peerKeyProofInput(parts: PeerKeyProofParts): Bytes {
  return concatBytes(utf8(PEER_KEY_PROOF_DOMAIN), utf8(canonicalize(parts)));
}

export async function verifyPeerKeyProof(
  parts: PeerKeyProofParts,
  proof: string,
): Promise<boolean> {
  try {
    return await verifyEd25519(
      rawPublicKey(parts.peer_key),
      peerKeyProofInput(parts),
      base64urlToBytes(proof),
    );
  } catch {
    return false;
  }
}
