import { connect } from "node:net";
import path from "node:path";

export function formatUnixGatewayUrl(socketPath: string, requestPath = "/"): string {
  return `ws+unix:${encodeURIComponent(socketPath)}:${requestPath}`;
}

export function unixWebSocketOptions(socketPath: string) {
  // ws URL-encodes spaces in its default Unix dialer. The filesystem path is already literal.
  return { createConnection: () => connect(socketPath), followRedirects: false };
}

/** Local, filesystem-authorized WebSocket transport. Never a TCP fallback. */
export function parseUnixGatewayUrl(url: string): { socketPath: string; path: string } | undefined {
  if (!url.startsWith("ws+unix:")) {
    return undefined;
  }
  const separator = url.indexOf(":", "ws+unix:".length);
  const socketPart = url.slice("ws+unix:".length, separator);
  const socketPath = socketPart.startsWith("/") ? socketPart : decodeURIComponent(socketPart);
  const requestPath = url.slice(separator + 1);
  if (
    separator < 0 ||
    !path.isAbsolute(socketPath) ||
    !requestPath.startsWith("/") ||
    socketPath.includes("\0") ||
    /[\r\n?#]/u.test(socketPart)
  ) {
    throw new Error("invalid Unix Gateway URL");
  }
  return { socketPath, path: requestPath };
}
