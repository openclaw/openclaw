export function verifyRelayAuthV2(pairing: {
  relayUrl: string;
  token: string;
  expectedInstanceId?: string;
}): Promise<string>;
export function verifyLegacyRelayOwner(params: {
  token: string;
  port: number;
  profile: string;
}): Promise<string>;

export function openAuthenticatedRelaySocket(params: {
  relayUrl: string;
  token: string;
  authVersion: 2 | 3;
  ownerInspection?: { port: number; profile: string };
  expectedInstanceId?: string;
  listener?: import("./relay-listener.js").RelayListenerAudience;
  isCurrent: (socket: WebSocket) => boolean;
  onAuthenticated: (
    socket: WebSocket,
    audience: import("./relay-listener.js").RelayListenerAudience | undefined,
    instanceId: string,
  ) => void | Promise<void>;
  onApplicationMessage: (socket: WebSocket, message: Record<string, unknown>) => void;
  onAuthenticationFailure: (socket: WebSocket, error: unknown) => void;
  onClose: (socket: WebSocket, authenticated: boolean) => void;
}): WebSocket;
