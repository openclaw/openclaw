export const EXTENSION_RELAY_V2_PROTOCOL: string;
export function parseRelayAuthJson(raw: string): Record<string, unknown> | null;
export function createRelayOwnerAuthClient(params: {
  token: string;
  port: number;
  profile: string;
  cryptoApi?: Crypto;
  now?: () => number;
  clientNonce?: string;
}): ReturnType<typeof createExtensionRelayAuthClient>;
export function createExtensionRelayAuthClient(params: {
  token: string;
  relayUrl: string;
  cryptoApi?: Crypto;
  now?: () => number;
  clientNonce?: string;
}): Promise<{
  readonly instanceId: string | undefined;
  start(): { type: "auth.hello"; v: 2; keyId: string; clientNonce: string };
  acceptChallenge(message: unknown): Promise<{
    type: "auth.response";
    v: 2;
    sessionId: string;
    clientProof: string;
  }>;
  acceptOk(message: unknown): Promise<void>;
}>;
