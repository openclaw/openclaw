import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { type ToolGrant, toolGrantNames } from "../../shared/tool-grant.js";
/** Projects a safe MCP catalog miss into terminal metadata for operator diagnostics. */
import { CODE_MODE_EXEC_TOOL_NAME, CODE_MODE_WAIT_TOOL_NAME } from "../code-mode-control-tools.js";
import { TOOL_CALL_RAW_TOOL_NAME } from "../core-tool-facts.js";
import type { ToolErrorSummary } from "../tool-error-summary.js";
import { normalizeToolPolicyName } from "../tool-policy.js";
import type { EmbeddedRunTerminalToolFailure } from "./result.types.js";

// Only persist the catalog-miss form emitted by the Code Mode bridge. Tool
// error text otherwise can contain command output, private paths, or values
// that known-secret redaction cannot establish as safe for durable history.
// The bridge surfaces the miss to exec/wait as a thrown error, so the recorded
// text is `Error: <formatter line>` plus a controller stack frame; recovery
// phrasing is `tools.*` from the exec bridge and `openclaw.tools.*` from the
// gated tool-search surface. Match the exact formatter line on the first line.
const SAFE_MCP_CATALOG_MISS =
  /^(?:Error: )?Unknown tool id: MCP\.[A-Za-z0-9][A-Za-z0-9._-]*\. (?:Did you mean: [^\r\n]+\? )?Use (?:openclaw\.tools\.search to find a tool, openclaw\.tools\.describe to inspect it, then openclaw\.tools\.call|tools\.search to find a tool, tools\.describe to inspect it, then tools\.call) with the exact id or name\.$/;
// Tool Search dispatch takes a catalog id `mcp:<server>:<tool>` or the bare `<server>__<tool>`
// name. Either is model text, so only a name the run's own allowlist also lists is persisted;
// the rest of the line is never kept. Match the prefix only: the recorded tool error is
// truncated, and long suggestions can cut off the recovery sentence.
const SAFE_DISPATCH_MCP_CATALOG_MISS =
  /^(?:Error: )?Unknown tool id: (?:mcp:[A-Za-z0-9][A-Za-z0-9._-]*:([A-Za-z0-9][A-Za-z0-9._-]*)|([A-Za-z0-9][A-Za-z0-9._-]*__[A-Za-z0-9._-]+))\. (?:Did you mean: |Use tool_search )/;
const CONFIGURED_TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CODE_MODE_MCP_CATALOG_MISS_MESSAGE = "Code Mode could not resolve a configured MCP tool.";

/** The operator-facing cause for a persisted catalog miss. */
export function formatMcpCatalogMissMessage(failure: EmbeddedRunTerminalToolFailure): string {
  return failure.configuredToolName
    ? `MCP tool ${failure.configuredToolName} is in this automation's toolsAllow, but its MCP server no longer offers it or the server's toolFilter.include hides it. Replace the name in both lists with the server's current tool name.`
    : CODE_MODE_MCP_CATALOG_MISS_MESSAGE;
}

/** Validates the only terminal tool failure fact safe to persist in cron history. */
export function isEmbeddedRunTerminalToolFailure(
  value: unknown,
): value is EmbeddedRunTerminalToolFailure {
  const failure = asOptionalObjectRecord(value);
  if (failure?.source !== "tool" || failure.code !== "UNKNOWN_TOOL_ID") {
    return false;
  }
  if (failure.toolName === TOOL_CALL_RAW_TOOL_NAME) {
    return (
      typeof failure.configuredToolName === "string" &&
      CONFIGURED_TOOL_NAME.test(failure.configuredToolName)
    );
  }
  return (
    (failure.toolName === CODE_MODE_EXEC_TOOL_NAME ||
      failure.toolName === CODE_MODE_WAIT_TOOL_NAME) &&
    failure.configuredToolName === undefined
  );
}

/** Only the allowlisted catalog miss can enter cron history; other errors stay generic. */
export function resolveEmbeddedRunTerminalToolFailure(params: {
  trigger?: string | undefined;
  codeModeEngaged?: boolean | undefined;
  lastToolError?: ToolErrorSummary | undefined;
  /** The run's tool allowlist; a dispatch miss is persisted only for a name it lists. */
  toolsAllow?: ToolGrant<readonly string[]> | undefined;
}): EmbeddedRunTerminalToolFailure | undefined {
  const failure = params.lastToolError;
  if (params.trigger !== "cron" || !failure) {
    return undefined;
  }
  const normalizedToolName = normalizeToolPolicyName(failure.toolName);
  const failureFirstLine = failure.error?.split(/\r?\n/, 1)[0];
  if (!failureFirstLine) {
    return undefined;
  }
  if (normalizedToolName === TOOL_CALL_RAW_TOOL_NAME) {
    const match = SAFE_DISPATCH_MCP_CATALOG_MISS.exec(failureFirstLine);
    const missing = match?.[1] ?? match?.[2];
    return missing && toolGrantNames(params.toolsAllow)?.includes(missing)
      ? {
          source: "tool",
          toolName: TOOL_CALL_RAW_TOOL_NAME,
          code: "UNKNOWN_TOOL_ID",
          configuredToolName: missing,
        }
      : undefined;
  }
  if (
    params.codeModeEngaged !== true ||
    (normalizedToolName !== CODE_MODE_EXEC_TOOL_NAME &&
      normalizedToolName !== CODE_MODE_WAIT_TOOL_NAME) ||
    !SAFE_MCP_CATALOG_MISS.test(failureFirstLine)
  ) {
    return undefined;
  }
  return {
    source: "tool",
    toolName: normalizedToolName,
    code: "UNKNOWN_TOOL_ID",
  };
}
