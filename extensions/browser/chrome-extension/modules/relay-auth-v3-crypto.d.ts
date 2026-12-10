export {
  RELAY_AUTH_LABEL,
  requireRelayCrypto,
  relayBytesFromBase64Url,
  randomRelayBase64Url,
  extensionRelayAuthResource,
  importRelayHmacKey,
  deriveRelayAuthKeyId,
} from "./relay-auth-crypto.js";
export const RELAY_AUTH_VERSION: 3;
export type RelayAuthProofFields = {
  keyId: string;
  instanceId: string;
  sessionId: string;
  clientNonce: string;
  serverNonce: string;
  issuedAtMs: number;
  expiresAtMs: number;
  audience: import("./relay-listener.js").RelayListenerAudience;
  role: "extension" | "cdp";
  transport: "websocket" | "connection";
  method: "GET" | "SEQUENCE";
  resource: string;
  flow: "extension" | "cdp" | "json-list" | "owner";
};
export function canonicalRelayAuthProofBytes(
  proofKind: "server" | "client" | "accept",
  fields: RelayAuthProofFields,
  clientProof?: string,
): Uint8Array;
export function computeRelayAuthProof(
  token: string,
  proofKind: "server" | "client" | "accept",
  fields: RelayAuthProofFields,
  clientProof?: string,
  cryptoApi?: Crypto,
): Promise<string>;
