import { RELAY_AUTH_LABEL, signRelayAuthProof } from "./relay-auth-crypto.js";
export {
  RELAY_AUTH_LABEL,
  requireRelayCrypto,
  relayBytesFromBase64Url,
  randomRelayBase64Url,
  extensionRelayAuthResource,
  importRelayHmacKey,
  deriveRelayAuthKeyId,
} from "./relay-auth-crypto.js";

export const RELAY_AUTH_VERSION = 3;
const textEncoder = new TextEncoder();

export function canonicalRelayAuthProofBytes(proofKind, fields, clientProof) {
  if (proofKind !== "server" && proofKind !== "client" && proofKind !== "accept") {
    throw new Error("invalid relay auth proof kind");
  }
  const values = [
    RELAY_AUTH_LABEL,
    3,
    proofKind,
    fields.keyId,
    fields.instanceId,
    fields.sessionId,
    fields.clientNonce,
    fields.serverNonce,
    fields.issuedAtMs,
    fields.expiresAtMs,
    fields.audience,
    fields.role,
    fields.transport,
    fields.method,
    fields.resource,
    fields.flow,
  ];
  if (proofKind === "accept") {
    if (typeof clientProof !== "string") {
      throw new Error("accept proof requires clientProof");
    }
    values.push(clientProof);
  }
  return textEncoder.encode(JSON.stringify(values));
}

export function computeRelayAuthProof(token, proofKind, fields, clientProof, cryptoApi) {
  return signRelayAuthProof(
    token,
    canonicalRelayAuthProofBytes(proofKind, fields, clientProof),
    cryptoApi,
  );
}
