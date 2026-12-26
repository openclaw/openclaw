export function openAuthenticatedRelaySocket(params: {
  relayUrl: string;
  token: string;
  listener?: import("./relay-auth-v2-crypto.js").RelayListenerAudience;
  isCurrent: (socket: WebSocket) => boolean;
  onAuthenticated: (socket: WebSocket) => void | Promise<void>;
  onApplicationMessage: (socket: WebSocket, message: Record<string, unknown>) => void;
  onAuthenticationFailure: (socket: WebSocket, error: unknown) => void;
  onClose: (socket: WebSocket) => void;
}): WebSocket;
