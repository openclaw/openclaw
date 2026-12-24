export function parseRelayAuthJson(raw: string): Record<string, unknown> | null;
export function createExtensionRelayAuthClient(params: {
  token: string;
  relayUrl: string;
  listener?: import("./relay-auth-v2-crypto.js").RelayListenerAudience;
  cryptoApi?: Crypto;
  now?: () => number;
  clientNonce?: string;
}): Promise<{
  start(): { type: "auth.hello"; v: 2 | 3; keyId: string; clientNonce: string };
  acceptChallenge(message: unknown): Promise<{
    type: "auth.response";
    v: 2 | 3;
    sessionId: string;
    clientProof: string;
  }>;
  acceptOk(message: unknown): Promise<void>;
}>;
