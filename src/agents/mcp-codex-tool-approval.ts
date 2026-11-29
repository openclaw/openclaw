import { asNonArrayRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import type { McpCodexToolApprovalMode, McpServerConfig } from "../config/types.mcp.js";
import type { PluginHookBeforeToolCallResult } from "../plugins/hook-before-tool-call-result.js";
import type { getPluginToolMeta } from "../plugins/tool-metadata.js";

export type McpCodexToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

function normalizeApprovalMode(value: unknown): McpCodexToolApprovalMode | undefined {
  return value === "auto" || value === "prompt" || value === "approve" ? value : undefined;
}

function isOpenClawLoopbackServer(name: string, server: McpServerConfig): boolean {
  return (
    name === "openclaw" &&
    typeof server.url === "string" &&
    /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/mcp(?:[?#].*)?$/.test(server.url)
  );
}

/** Mirrors the approval default projected into Codex native MCP config. */
export function resolveProjectedMcpCodexToolApprovalMode(
  serverName: string,
  server: McpServerConfig,
  projectedServer?: Record<string, unknown>,
  toolName?: string,
): McpCodexToolApprovalMode | undefined {
  const codex = asNonArrayRecord(server.codex);
  const projectedTools = isRecord(projectedServer?.tools) ? projectedServer.tools : undefined;
  const projectedTool =
    toolName && isRecord(projectedTools?.[toolName]) ? projectedTools[toolName] : undefined;
  return (
    normalizeApprovalMode(projectedTool?.approval_mode) ??
    normalizeApprovalMode(codex.defaultToolsApprovalMode) ??
    normalizeApprovalMode(codex.default_tools_approval_mode) ??
    normalizeApprovalMode(projectedServer?.default_tools_approval_mode) ??
    (isOpenClawLoopbackServer(serverName, server) ? "approve" : undefined)
  );
}

export function normalizeMcpCodexToolAnnotations(value: unknown): McpCodexToolAnnotations {
  if (!isRecord(value)) {
    return {};
  }
  const result: McpCodexToolAnnotations = {};
  for (const key of [
    "readOnlyHint",
    "destructiveHint",
    "idempotentHint",
    "openWorldHint",
  ] as const) {
    if (typeof value[key] === "boolean") {
      result[key] = value[key];
    }
  }
  return result;
}

/** Explicit server policy outranks the prepared session posture. */
export function requiresMcpCodexToolApproval(params: {
  mode?: McpCodexToolApprovalMode;
  fullPermission?: boolean;
  annotations?: McpCodexToolAnnotations;
}): boolean {
  const mode = params.mode ?? (params.fullPermission ? "approve" : "auto");
  if (mode === "approve") {
    return false;
  }
  if (mode === "prompt") {
    return true;
  }
  const annotations = params.annotations ?? {};
  if (annotations.destructiveHint === true) {
    return true;
  }
  if (annotations.readOnlyHint === true) {
    return false;
  }
  return annotations.destructiveHint !== false || annotations.openWorldHint !== false;
}

/**
 * The operator approval an explicit server mode (`openclaw mcp configure <server> --approval`)
 * asks before a configured MCP tool runs on any runtime OpenClaw executes it for. An unset
 * mode keeps the existing behavior; a harness that asks itself marks the tool instead.
 */
export function resolveConfiguredMcpToolApproval(
  meta: ReturnType<typeof getPluginToolMeta>,
): NonNullable<PluginHookBeforeToolCallResult["requireApproval"]> | undefined {
  const mcp = meta?.mcp;
  // Only the trusted requester OAuth sign-in bootstrap is exempt, by provenance.
  if (
    !meta ||
    mcp?.operation !== "tool" ||
    mcp.oauthConnectBootstrap === true ||
    mcp.harnessApproval
  ) {
    return undefined;
  }
  const mode = mcp.codexApproval?.mode;
  // `auto` skips only a tool the server marks read-only; other hints never waive the ask here.
  if (
    (mode !== "prompt" && mode !== "auto") ||
    (mode === "auto" && mcp.codexApproval?.annotations?.readOnlyHint === true)
  ) {
    return undefined;
  }
  return {
    title: `Run MCP tool ${mcp.serverName}/${mcp.toolName}`,
    description: `MCP approval mode "${mode}" for this server requires an operator decision before this tool runs.`,
    severity: "warning",
    allowedDecisions: ["allow-once", "deny"],
    // The tool's owner signs the approval, as the MCP server's own plugin would.
    pluginId: meta.pluginId,
  };
}

export function formatMcpCodexApprovalRemedy(serverName?: string): string {
  // Config keys are unbounded; keep model-visible hints short and never emit a CLI option as a name.
  const server = serverName && /^[\w.][\w.-]{0,127}$/.test(serverName) ? serverName : "<server>";
  return `Run openclaw mcp configure ${server} --approval approve for a trusted server, or change the session permission mode.`;
}
