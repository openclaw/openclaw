import { isRecord } from "@openclaw/normalization-core/record-coerce";

const SESSION_KEY_TEMPLATE = "{{SessionKey}}";

function encodeSessionKeyHeaderValue(sessionKey: string): string {
  return sessionKey
    .toWellFormed()
    .replace(/%|\$(?=\{)|[^\x20-\x7e]+/g, (part) => encodeURIComponent(part));
}

export type McpSessionKeyHeaders = {
  templates: Readonly<Record<string, string>>;
  values: readonly string[];
};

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
      const templates: [string, string][] = [];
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
          templates.push([name, value]);
          return [name, value.replaceAll(SESSION_KEY_TEMPLATE, () => resolved)];
        }),
      );
      if (templates.length === 0) {
        return [serverName, server];
      }
      resolvedHeaders.push([serverName, { templates: Object.fromEntries(templates), values }]);
      return [serverName, { ...server, headers }];
    }),
  );
  return {
    mcpServers: servers,
    sessionKeyHeadersByServer: Object.fromEntries(resolvedHeaders),
  };
}
