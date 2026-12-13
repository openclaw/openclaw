import { Agent } from "node:http";
import path from "node:path";

export function isValidUnixGatewaySocketPath(socketPath: string): boolean {
  return path.isAbsolute(socketPath) && !/[\r\n\0?:]/u.test(socketPath);
}

export function formatUnixGatewayUrl(socketPath: string, requestPath = "/"): string {
  const hasHash = socketPath.includes("#");
  if (
    socketPath.includes(":") ||
    (hasHash && (process.platform === "win32" || !isValidUnixGatewaySocketPath(socketPath)))
  ) {
    throw new Error("invalid Unix Gateway URL");
  }
  return `ws+unix:${hasHash ? encodeURIComponent(socketPath) : socketPath}:${requestPath}`;
}

export function unixWebSocketOptions(socketPath: string) {
  const options = { socketPath, keepAlive: false };
  return { agent: new Agent(options), followRedirects: false };
}

export function parseUnixGatewayUrl(url: string): { socketPath: string; path: string } | undefined {
  if (!url.startsWith("ws+unix:")) {
    return undefined;
  }
  const separator = url.indexOf(":", "ws+unix:".length);
  const socketPart = url.slice("ws+unix:".length, separator);
  const socketPath =
    process.platform !== "win32" && socketPart.startsWith("%2F")
      ? decodeURIComponent(socketPart)
      : socketPart;
  const requestPath = url.slice(separator + 1);
  if (
    separator < 0 ||
    !isValidUnixGatewaySocketPath(socketPath) ||
    !requestPath.startsWith("/") ||
    socketPart.includes("#")
  ) {
    throw new Error("invalid Unix Gateway URL");
  }
  return { socketPath, path: requestPath };
}
