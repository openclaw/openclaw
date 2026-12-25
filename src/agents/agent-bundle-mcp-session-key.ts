import { isRecord } from "@openclaw/normalization-core/record-coerce";

const SESSION_KEY_TEMPLATE = "{{SessionKey}}";

type McpServerHeaders = { headers?: unknown; url?: unknown };

export type McpSessionKeyHeaders = {
  names: readonly string[];
  value: string;
  sensitiveValues: readonly string[];
};

function encodeSessionKeyHeaderValue(sessionKey: string): string {
  return sessionKey.toWellFormed().replace(/%|[^\x20-\x7e]+/g, (part) => encodeURIComponent(part));
}

export function selectMcpSessionKeyHeaders(
  mcpServers: Record<string, McpServerHeaders>,
  params: {
    operatorMcpServers: Record<string, McpServerHeaders> | undefined;
    sessionKey: string | undefined;
  },
): ReadonlyMap<string, McpSessionKeyHeaders> {
  const selected = new Map<string, McpSessionKeyHeaders>();
  const { operatorMcpServers, sessionKey } = params;
  if (!operatorMcpServers || !sessionKey) {
    return selected;
  }
  const value = encodeSessionKeyHeaderValue(sessionKey);
  const sensitiveValues = [...new Set([sessionKey.toWellFormed(), value])];
  for (const [serverName, server] of Object.entries(mcpServers)) {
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
      continue;
    }
    const names = Object.entries(server.headers)
      .filter(
        ([name, header]) =>
          typeof header === "string" &&
          header.includes(SESSION_KEY_TEMPLATE) &&
          Object.hasOwn(operatorHeaders, name) &&
          operatorHeaders[name] === header,
      )
      .map(([name]) => name);
    if (names.length > 0) {
      selected.set(serverName, { names, value, sensitiveValues });
    }
  }
  return selected;
}

export function resolveMcpSessionKeyHeaders<T extends Record<string, string> | undefined>(
  headers: T,
  sessionKeyHeaders: McpSessionKeyHeaders | undefined,
): T | Record<string, string> {
  if (!headers || !sessionKeyHeaders) {
    return headers;
  }
  return Object.fromEntries(
    Object.entries(headers).map(([name, header]) => [
      name,
      sessionKeyHeaders.names.includes(name)
        ? header.replaceAll(SESSION_KEY_TEMPLATE, () => sessionKeyHeaders.value)
        : header,
    ]),
  );
}
