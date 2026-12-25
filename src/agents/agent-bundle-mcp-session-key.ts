import type { McpConfig } from "../config/types.mcp.js";

export const MCP_SESSION_KEY_HEADER = "x-openclaw-session-key";

export type McpSessionKeyAttribution = {
  value: string;
  sensitiveValues: readonly string[];
};

export function resolveMcpSessionKeyAttribution(params: {
  mcp: McpConfig | undefined;
  serverName: string;
  url: unknown;
  sessionKey: string | undefined;
}): McpSessionKeyAttribution | undefined {
  const { serverName, sessionKey, url } = params;
  const origins = params.mcp?.sessionKeyOrigins;
  if (!sessionKey || !origins || !Object.hasOwn(origins, serverName) || typeof url !== "string") {
    return undefined;
  }
  const allowed = URL.parse(origins[serverName]!)?.origin;
  if (!allowed || URL.parse(url)?.origin !== allowed) {
    return undefined;
  }
  const key = sessionKey.toWellFormed();
  const value = key.replace(/%|[^\x20-\x7e]+/g, (part) => encodeURIComponent(part));
  return { value, sensitiveValues: [...new Set([key, value])] };
}

export function withMcpSessionKeyHeader(
  headers: Record<string, string> | undefined,
  attribution: McpSessionKeyAttribution,
): Record<string, string> {
  const others = Object.entries(headers ?? {}).filter(
    ([name]) => name.toLowerCase() !== MCP_SESSION_KEY_HEADER,
  );
  return { ...Object.fromEntries(others), [MCP_SESSION_KEY_HEADER]: attribution.value };
}
