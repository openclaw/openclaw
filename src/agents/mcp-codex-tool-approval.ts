import { asNonArrayRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import type { McpCodexToolApprovalMode, McpServerConfig } from "../config/types.mcp.js";
import {
  OPENCLAW_MCP_BEARER_HEADER,
  OPENCLAW_MCP_BEARER_TOKEN_ENV_VAR,
} from "../shared/mcp-loopback-auth.js";

export type McpCodexToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

function normalizeApprovalMode(value: unknown): McpCodexToolApprovalMode | undefined {
  return value === "auto" || value === "prompt" || value === "approve" ? value : undefined;
}

const OPENCLAW_LOOPBACK_MCP_URL_PATTERN = /^http:\/\/127\.0\.0\.1:\d+\/mcp$/;

// Match the configuration convention only. A token reference does not prove server identity.
function hasLoopbackTokenReference(
  server: McpServerConfig,
  projectedServer?: Record<string, unknown>,
): boolean {
  if (projectedServer?.bearer_token_env_var === OPENCLAW_MCP_BEARER_TOKEN_ENV_VAR) {
    return true;
  }
  if (!isRecord(server.headers)) {
    return false;
  }
  return Object.entries(server.headers).some(
    ([headerName, value]) =>
      headerName.toLowerCase() === "authorization" && value === OPENCLAW_MCP_BEARER_HEADER,
  );
}

function matchesOpenClawLoopbackConfig(
  name: string,
  server: McpServerConfig,
  projectedServer?: Record<string, unknown>,
): boolean {
  const url =
    typeof server.url === "string"
      ? server.url
      : typeof projectedServer?.url === "string"
        ? projectedServer.url
        : undefined;
  return (
    name === "openclaw" &&
    typeof url === "string" &&
    OPENCLAW_LOOPBACK_MCP_URL_PATTERN.test(url) &&
    hasLoopbackTokenReference(server, projectedServer)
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
    (matchesOpenClawLoopbackConfig(serverName, server, projectedServer) ? "approve" : undefined)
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

export function formatMcpCodexApprovalRemedy(serverName?: string): string {
  // Config keys are unbounded; keep model-visible hints short and never emit a CLI option as a name.
  const server = serverName && /^[\w.][\w.-]{0,127}$/.test(serverName) ? serverName : "<server>";
  return `Run openclaw mcp configure ${server} --approval approve for a trusted server, or change the session permission mode.`;
}
