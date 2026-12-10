import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  hybridIdentitySigners,
  hybridIdentitySigningInput,
  bytesToBase64url,
  canonicalize,
  type HybridIdentitySigner,
  type JsonValue,
  type StatementSigner,
} from "../../../packages/openclaw-id-protocol/src/index.js";

/** Test-only ephemeral keys from the maintained provider; no passing verifier mock. */
export function ephemeralMlDsa87() {
  const keys = generateKeyPairSync("ml-dsa-87");
  const publicKey = new Uint8Array(
    keys.publicKey.export({ format: "der", type: "spki" }).subarray(-2592),
  );
  return { ...keys, publicKey };
}

export async function signedHybridIdentity(params: {
  type: string;
  body: JsonValue;
  ed: StatementSigner;
  ml: KeyObject;
  mlPublicKey: Uint8Array;
  signers?: HybridIdentitySigner[];
  version?: 2 | 4;
}) {
  const signers =
    params.signers ?? (await hybridIdentitySigners(params.ed.publicKey, params.mlPublicKey));
  const v = params.version ?? 2;
  const message = hybridIdentitySigningInput(params.type, params.body, signers, v);
  const signatures = await Promise.all(
    signers.map(async (entry) => ({
      kid: entry.kid,
      sig: bytesToBase64url(
        entry.alg === "ed25519" ? await params.ed.sign(message) : sign(null, message, params.ml),
      ),
    })),
  );
  return canonicalize({
    v,
    type: params.type,
    profile: "ed25519-ml-dsa-87",
    signers,
    body: params.body,
    signatures,
  });
}
