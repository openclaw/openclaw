export function openAuthenticatedRelaySocket(params: {
  relayUrl: string;
  token: string;
  authVersion: 2 | 3;
  listener?: import("./relay-listener.js").RelayListenerAudience;
  isCurrent: (socket: WebSocket) => boolean;
  onAuthenticated: (
    socket: WebSocket,
    audience: import("./relay-listener.js").RelayListenerAudience | undefined,
  ) => void | Promise<void>;
  onApplicationMessage: (socket: WebSocket, message: Record<string, unknown>) => void;
  onAuthenticationFailure: (socket: WebSocket, error: unknown) => void;
  onClose: (socket: WebSocket, authenticated: boolean) => void;
}): WebSocket;
