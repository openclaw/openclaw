import type { ConnectParams } from "@openclaw/gateway-client/browser";

export type NativeGatewayAuthorization = {
  client: ConnectParams["client"];
  scopes: string[];
  auth:
    | { deviceToken: string; token?: never; password?: never }
    | { token: string; deviceToken?: never; password?: never }
    | { password: string; token?: never; deviceToken?: never }
    | { deviceToken?: never; token?: never; password?: never };
  device: NonNullable<ConnectParams["device"]>;
};

export type ChallengeMessage = { id: string; nonce: string; signedAt: number };

export type NativeGatewayConnectAuth = (challenge: {
  gatewayUrl: string;
  nonce: string;
  signedAt: number;
  signal: AbortSignal;
}) => Promise<NativeGatewayAuthorization>;

// A current native grant can become available again after the app reconnects.
// Retry through that same owner; malformed proofs and route violations stay terminal.
export class NativeGatewayAuthUnavailableError extends Error {
  retryAfterMs?: number;
}
