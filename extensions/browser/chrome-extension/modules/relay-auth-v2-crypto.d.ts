export const RELAY_AUTH_LABEL: "openclaw.browser-relay.auth";
export function requireRelayCrypto(cryptoApi: Crypto): Crypto;
export function relayBytesFromBase64Url(
  value: unknown,
  expectedLength: number,
  field: string,
): Uint8Array;
export function randomRelayBase64Url(cryptoApi: Crypto, byteLength: number): string;
export function extensionRelayAuthResource(relayUrl: string): string;
export type RelayAuthProofFields = {
  keyId: string;
  instanceId: string;
  sessionId: string;
  clientNonce: string;
  serverNonce: string;
  issuedAtMs: number;
  expiresAtMs: number;
  audience?: RelayListenerAudience;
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
export function importRelayHmacKey(token: string, cryptoApi: Crypto): Promise<CryptoKey>;
export function deriveRelayAuthKeyId(token: string, cryptoApi?: Crypto): Promise<string>;
export function computeRelayAuthProof(
  token: string,
  proofKind: "server" | "client" | "accept",
  fields: RelayAuthProofFields,
  clientProof?: string,
  cryptoApi?: Crypto,
): Promise<string>;
export type RelayListenerKind = "relay" | "gateway";
export type RelayListenerAudience = `${RelayListenerKind}:${number}`;
export function relayListenerAudience(kind: RelayListenerKind, port: number): RelayListenerAudience;
export function isRelayListenerAudience(
  value: unknown,
  kind?: RelayListenerKind,
): value is RelayListenerAudience;
export function extensionRelayListenerKind(url: URL): RelayListenerKind;
