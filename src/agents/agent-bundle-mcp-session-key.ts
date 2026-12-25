import { isRecord } from "@openclaw/normalization-core/record-coerce";

export const MCP_SESSION_KEY_ENV = "OPENCLAW_MCP_SESSION_KEY";
const SESSION_KEY_TEMPLATE = `\${${MCP_SESSION_KEY_ENV}}`;

// Reversible with decodeURIComponent; ordinary printable ASCII keys stay unchanged.
// "${" is encoded so a key can never expand as another template in a native CLI config.
function encodeSessionKeyHeaderValue(sessionKey: string): string {
  return sessionKey
    .toWellFormed()
    .replace(/%|\$(?=\{)|[^\x20-\x7e]+/g, (part) => encodeURIComponent(part));
}

/**
 * Resolves only the session-key template, so Gateway and native clients send the same header.
 * Without a session key the template stays literal. `quote` protects the value from a native
 * client that expands variables in its own config.
 */
export function resolveMcpSessionKeyHeaders<T extends { headers?: unknown }>(
  mcpServers: Record<string, T>,
  sessionKey?: string,
  quote: (value: string) => string = (value) => value,
): Record<string, T> {
  const resolved = quote(
    sessionKey ? encodeSessionKeyHeaderValue(sessionKey) : SESSION_KEY_TEMPLATE,
  );
  if (resolved === SESSION_KEY_TEMPLATE) {
    return mcpServers;
  }
  return Object.fromEntries(
    Object.entries(mcpServers).map(([serverName, server]) => [
      serverName,
      isRecord(server.headers)
        ? {
            ...server,
            headers: Object.fromEntries(
              Object.entries(server.headers).map(([name, value]) => [
                name,
                typeof value === "string"
                  ? value.replaceAll(SESSION_KEY_TEMPLATE, () => resolved)
                  : value,
              ]),
            ),
          }
        : server,
    ]),
  );
}
