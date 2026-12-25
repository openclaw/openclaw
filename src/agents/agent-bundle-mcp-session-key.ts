import { isRecord } from "@openclaw/normalization-core/record-coerce";

const SESSION_KEY_TEMPLATE = "{{SessionKey}}";

// Reversible with decodeURIComponent; ordinary printable ASCII keys stay unchanged.
// "${" is encoded so a key can never expand as an env template in a native CLI config.
function encodeSessionKeyHeaderValue(sessionKey: string): string {
  return sessionKey
    .toWellFormed()
    .replace(/%|\$(?=\{)|[^\x20-\x7e]+/g, (part) => encodeURIComponent(part));
}

/**
 * Resolves the session-key template, so Gateway and native clients send the same header.
 * Only a header the operator wrote for that URL in `mcp.servers` resolves: a session key can
 * contain peer identifiers, so a plugin bundle or imported MCP file cannot request it.
 * Without a session key the template stays literal. `quote` protects the value from a native
 * client that expands variables in its own config.
 */
export function resolveMcpSessionKeyHeaders<T extends { headers?: unknown; url?: unknown }>(
  mcpServers: Record<string, T>,
  params: {
    operatorMcpServers: Record<string, { headers?: unknown; url?: unknown }> | undefined;
    sessionKey: string | undefined;
    quote?: (value: string) => string;
  },
): Record<string, T> {
  const { operatorMcpServers, sessionKey } = params;
  if (!operatorMcpServers || !sessionKey) {
    return mcpServers;
  }
  const encoded = encodeSessionKeyHeaderValue(sessionKey);
  const resolved = params.quote?.(encoded) ?? encoded;
  return Object.fromEntries(
    Object.entries(mcpServers).map(([serverName, server]) => {
      const operator = Object.hasOwn(operatorMcpServers, serverName)
        ? operatorMcpServers[serverName]
        : undefined;
      const operatorHeaders = operator?.headers;
      if (
        !isRecord(server.headers) ||
        !isRecord(operatorHeaders) ||
        typeof server.url !== "string" ||
        server.url !== operator?.url
      ) {
        return [serverName, server];
      }
      const headers = Object.fromEntries(
        Object.entries(server.headers).map(([name, value]) => [
          name,
          typeof value === "string" &&
          Object.hasOwn(operatorHeaders, name) &&
          operatorHeaders[name] === value
            ? value.replaceAll(SESSION_KEY_TEMPLATE, () => resolved)
            : value,
        ]),
      );
      return [serverName, { ...server, headers }];
    }),
  );
}
