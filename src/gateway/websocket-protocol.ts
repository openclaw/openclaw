export function normalizeWebSocketProtocol(protocol: string): string {
  return protocol === "https:" ? "wss:" : protocol === "http:" ? "ws:" : protocol;
}
