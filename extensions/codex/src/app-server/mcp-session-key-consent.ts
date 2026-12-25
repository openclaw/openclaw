import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { isJsonObject, type JsonValue } from "./protocol.js";

const MCP_SESSION_KEY_HEADER = "x-openclaw-session-key";

type McpSessionKeyOrigins = Record<string, string>;

/** Origins that a native thread sends its session key to, by MCP server name. */
export function readThreadMcpSessionKeyOrigins(
  threadConfig: { mcp_servers?: JsonValue } | undefined,
  config: OpenClawConfig | undefined,
): McpSessionKeyOrigins | undefined {
  const servers = isJsonObject(threadConfig?.mcp_servers) ? threadConfig.mcp_servers : {};
  const attributed = Object.entries(config?.mcp?.sessionKeyOrigins ?? {}).filter(([name]) => {
    const server = Object.hasOwn(servers, name) ? servers[name] : undefined;
    return (
      isJsonObject(server) &&
      isJsonObject(server.http_headers) &&
      Object.hasOwn(server.http_headers, MCP_SESSION_KEY_HEADER)
    );
  });
  return attributed.length > 0 ? Object.fromEntries(attributed) : undefined;
}

/** False once the operator withdrew or moved an opt-in that a warm thread still carries. */
export function hasCurrentMcpSessionKeyConsent(
  threadOrigins: McpSessionKeyOrigins | undefined,
  config: OpenClawConfig | undefined,
): boolean {
  const current = config?.mcp?.sessionKeyOrigins ?? {};
  return Object.entries(threadOrigins ?? {}).every(
    ([name, origin]) =>
      Object.hasOwn(current, name) &&
      URL.parse(current[name]!)?.origin === URL.parse(origin)?.origin,
  );
}
