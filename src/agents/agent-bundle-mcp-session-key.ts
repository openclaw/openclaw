import { isRecord } from "@openclaw/normalization-core/record-coerce";

const SESSION_KEY_TEMPLATE = "{{SessionKey}}";

// Reversible with decodeURIComponent; ordinary printable ASCII keys stay unchanged.
// "${" is encoded so a key can never project as an environment-backed header.
function encodeSessionKeyHeaderValue(sessionKey: string): string {
  return sessionKey
    .toWellFormed()
    .replace(/%|\$(?=\{)|[^\x20-\x7e]+/g, (part) => encodeURIComponent(part));
}

/** Names the resolved headers, so the transport keeps the key on its origin and out of diagnostics. */
export type McpSessionKeyHeaders = { names: readonly string[]; values: readonly string[] };

/**
 * Resolves the session-key template for clients that keep custom headers on the configured
 * origin across redirects: the Gateway client and a local Codex app-server.
 * Only a header the operator wrote for that URL in `mcp.servers` resolves: a session key can
 * contain peer identifiers, so a plugin bundle or imported MCP file cannot request it.
 * Without a session key the template stays literal.
 */
export function resolveMcpSessionKeyHeaders<T extends { headers?: unknown; url?: unknown }>(
  mcpServers: Record<string, T>,
  params: {
    operatorMcpServers: Record<string, { headers?: unknown; url?: unknown }> | undefined;
    sessionKey: string | undefined;
  },
): {
  mcpServers: Record<string, T>;
  sessionKeyHeadersByServer: Record<string, McpSessionKeyHeaders>;
} {
  const { operatorMcpServers, sessionKey } = params;
  if (!operatorMcpServers || !sessionKey) {
    return { mcpServers, sessionKeyHeadersByServer: {} };
  }
  const resolved = encodeSessionKeyHeaderValue(sessionKey);
  const values = [...new Set([sessionKey.toWellFormed(), resolved])];
  const resolvedHeaders: [string, McpSessionKeyHeaders][] = [];
  const servers = Object.fromEntries(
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
      const names: string[] = [];
      const headers = Object.fromEntries(
        Object.entries(server.headers).map(([name, value]) => {
          if (
            typeof value !== "string" ||
            !value.includes(SESSION_KEY_TEMPLATE) ||
            !Object.hasOwn(operatorHeaders, name) ||
            operatorHeaders[name] !== value
          ) {
            return [name, value];
          }
          names.push(name);
          return [name, value.replaceAll(SESSION_KEY_TEMPLATE, () => resolved)];
        }),
      );
      if (names.length === 0) {
        return [serverName, server];
      }
      resolvedHeaders.push([serverName, { names, values }]);
      return [serverName, { ...server, headers }];
    }),
  );
  return {
    mcpServers: servers,
    sessionKeyHeadersByServer: Object.fromEntries(resolvedHeaders),
  };
}
