import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  bridge87Signers,
  bridge87SigningInput,
  bytesToBase64url,
  canonicalize,
  type Bridge87Signer,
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

export async function signedBridge87<B extends JsonValue>(params: {
  type: string;
  body: B;
  ed: StatementSigner;
  ml: KeyObject;
  mlPublicKey: Uint8Array;
  signers?: Bridge87Signer[];
  version?: 2 | 4;
}) {
  const signers =
    params.signers ?? (await bridge87Signers(params.ed.publicKey, params.mlPublicKey));
  const v = params.version ?? 2;
  const message = bridge87SigningInput(params.type, params.body, signers, v);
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
    profile: "bridge87",
    signers,
    body: params.body,
    signatures,
  });
}
