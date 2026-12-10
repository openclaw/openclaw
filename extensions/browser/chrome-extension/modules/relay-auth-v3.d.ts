export const EXTENSION_RELAY_V3_PROTOCOL: string;
export function parseRelayAuthJson(raw: string): Record<string, unknown> | null;
export function createExtensionRelayAuthClient(params: {
  token: string;
  relayUrl: string;
  listener?: import("./relay-listener.js").RelayListenerAudience;
  cryptoApi?: Crypto;
  now?: () => number;
  clientNonce?: string;
}): Promise<{
  readonly instanceId: string | undefined;
  start(): { type: "auth.hello"; v: 3; keyId: string; clientNonce: string };
  acceptChallenge(message: unknown): Promise<{
    type: "auth.response";
    v: 3;
    sessionId: string;
    clientProof: string;
  }>;
  acceptOk(message: unknown): Promise<import("./relay-listener.js").RelayListenerAudience>;
}>;
