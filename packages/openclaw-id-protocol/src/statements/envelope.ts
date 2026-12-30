import { base64urlToBytes, bytesToBase64url, concatBytes, utf8, type Bytes } from "../bytes.js";
import { verifyEd25519, type StatementSigner } from "../crypto.js";
import { canonicalize, type JsonValue } from "../jcs.js";
import { formatEd25519PublicKey, rawPublicKey } from "../keys.js";
import { STATEMENT_VERSION, type StatementVersion } from "../version.js";
import type { SignedStatement, StatementBodies, StatementType } from "./types.js";

const DOMAIN_TAG: Record<StatementVersion, string> = { 1: "v1" };

export function statementDomain(
  type: StatementType,
  version: StatementVersion = STATEMENT_VERSION,
): string {
  return `openclaw/${type}/${DOMAIN_TAG[version]}\0`;
}

export function signingInput<T extends StatementType>(
  type: T,
  body: StatementBodies[T],
  version: StatementVersion = STATEMENT_VERSION,
): Bytes {
  const widened: StatementBodies[StatementType] = body;
  const json: JsonValue = widened;
  return concatBytes(utf8(statementDomain(type, version)), utf8(canonicalize(json)));
}

export async function signStatement<T extends StatementType>(
  type: T,
  body: StatementBodies[T],
  signer: StatementSigner,
): Promise<SignedStatement<T>> {
  const sig = await signer.sign(signingInput(type, body));
  const statement = {
    v: STATEMENT_VERSION,
    type,
    body,
    signer: formatEd25519PublicKey(signer.publicKey),
    alg: "ed25519",
    sig: bytesToBase64url(sig),
  };
  // SAFETY: literal fields build the envelope; TypeScript widens `v` and `alg` on the object.
  return statement as SignedStatement<T>;
}

export async function hasValidSignature(statement: SignedStatement): Promise<boolean> {
  let sig: Bytes;
  try {
    sig = base64urlToBytes(statement.sig);
  } catch {
    return false;
  }
  return verifyEd25519(
    rawPublicKey(statement.signer),
    signingInput(
      statement.type,
      // SAFETY: a SignedStatement's body always matches its `type`.
      statement.body as StatementBodies[typeof statement.type],
      statement.v,
    ),
    sig,
  );
}
