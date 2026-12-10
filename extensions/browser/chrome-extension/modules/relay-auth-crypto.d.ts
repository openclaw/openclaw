export const RELAY_AUTH_LABEL: "openclaw.browser-relay.auth";
export function requireRelayCrypto(cryptoApi: Crypto): Crypto;
export function relayBytesFromBase64Url(
  value: unknown,
  expectedLength: number,
  field: string,
): Uint8Array;
export function randomRelayBase64Url(cryptoApi: Crypto, byteLength: number): string;
export function extensionRelayAuthResource(relayUrl: string): string;
export function importRelayHmacKey(token: string, cryptoApi: Crypto): Promise<CryptoKey>;
export function deriveRelayAuthKeyId(token: string, cryptoApi?: Crypto): Promise<string>;
export function signRelayAuthProof(
  token: string,
  transcript: Uint8Array,
  cryptoApi?: Crypto,
): Promise<string>;
