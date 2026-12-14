import type { ToolsEffectiveEntry, ToolsEffectiveResult } from "../../api/types.ts";
import { formatUiExternalText } from "../format-error.ts";

export type McpToolEntry = ToolsEffectiveEntry & { mcpServer: string; mcpToolName: string };

export const toolsForServer = (
  result: ToolsEffectiveResult | null,
  serverName: string,
): McpToolEntry[] =>
  (result?.groups ?? [])
    .flatMap((group) => group.tools)
    .filter(
      (tool): tool is McpToolEntry =>
        tool.source === "mcp" && tool.mcpServer === serverName && Boolean(tool.mcpToolName),
    );

const MCP_DISCOVERY_NOTICE_IDS = new Set([
  "mcp-not-yet-connected",
  "mcp-not-yet-listed",
  "mcp-stale-catalog",
]);

export function mcpDiscoveryNotice(
  result: ToolsEffectiveResult | null,
  serverName: string,
): string | undefined {
  const notice = result?.notices?.find(
    (entry) => MCP_DISCOVERY_NOTICE_IDS.has(entry.id) && entry.servers?.includes(serverName),
  );
  return notice ? formatUiExternalText(notice.message) || undefined : undefined;
}

export function mcpServerDiagnostic(result: ToolsEffectiveResult | null, serverName: string) {
  const diagnostic = result?.notices?.find(
    (entry) => entry.id === `mcp-server-diagnostic:${serverName}`,
  );
  if (!diagnostic) {
    return undefined;
  }
  const prefix = `MCP server "${serverName}": `;
  return formatUiExternalText(
    diagnostic.message.startsWith(prefix)
      ? diagnostic.message.slice(prefix.length)
      : diagnostic.message,
  );
}

export type McpServerRuntime =
  | { kind: "unknown"; tools: McpToolEntry[] }
  | { kind: "pending"; tools: McpToolEntry[] }
  | { kind: "connected"; tools: McpToolEntry[] }
  | { kind: "no-tools"; tools: McpToolEntry[] }
  | { kind: "failing"; tools: McpToolEntry[]; message: string };

function resolveMcpServerRuntime(
  result: ToolsEffectiveResult | null,
  serverName: string,
): McpServerRuntime {
  if (!result) {
    return { kind: "unknown", tools: [] };
  }
  const tools = toolsForServer(result, serverName);
  const diagnostic = mcpServerDiagnostic(result, serverName);
  if (diagnostic !== undefined) {
    return { kind: "failing", tools, message: diagnostic };
  }
  if (tools.length > 0) {
    return { kind: "connected", tools };
  }
  return { kind: mcpDiscoveryNotice(result, serverName) ? "pending" : "no-tools", tools };
}

export type McpToolsRead = {
  result: ToolsEffectiveResult;
  servers: Readonly<Record<string, unknown>>;
};

export function resolveReadMcpServerRuntime(
  read: McpToolsRead | null,
  serverName: string,
  saved: unknown,
): McpServerRuntime {
  return read && JSON.stringify(read.servers[serverName]) === JSON.stringify(saved)
    ? resolveMcpServerRuntime(read.result, serverName)
    : resolveMcpServerRuntime(null, serverName);
}
