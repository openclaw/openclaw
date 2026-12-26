import type { Client, Tool } from "@modelcontextprotocol/client";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { McpServerConfig } from "../config/types.mcp.js";
import { logWarn } from "../logger.js";
import { levenshteinDistance } from "../shared/levenshtein-distance.js";
import type {
  McpCatalogTool,
  McpServerCatalog,
  McpToolCatalog,
} from "./agent-bundle-mcp-catalog.types.js";
import {
  readMcpAppIcons,
  readMcpAppSettingsCapability,
  readMcpAppToolExtensions,
} from "./mcp-app-extension-metadata.js";
import {
  normalizeMcpCodexToolAnnotations,
  resolveProjectedMcpCodexToolApprovalMode,
} from "./mcp-codex-tool-approval.js";
import { isMcpServiceAvailabilityError, redactMcpDiagnosticError } from "./mcp-error.js";
import {
  readMcpToolUiMetadata,
  sanitizeMcpMetadataText,
  summarizeServerCapabilities,
} from "./mcp-metadata.js";
import { McpStartupBackoffError, type McpCatalogFailureCode } from "./mcp-startup-backoff.js";
import { createListedMcpToolFilter, normalizeMcpToolFilter } from "./mcp-tool-filter.js";
import { normalizeMcpToolCatalog } from "./mcp-tool-metadata.js";

const MCP_INCLUDE_SUGGESTION_TOOL_LIMIT = 1024;
const MCP_TOOL_NAME_MAX_CHARS = 128;

export function describeBundleMcpCatalogError(
  error: unknown,
  transportType: "stdio" | "sse" | "streamable-http",
): { message: string; errorCode?: McpCatalogFailureCode } {
  const errorCode =
    error instanceof McpStartupBackoffError
      ? error.errorCode
      : isMcpServiceAvailabilityError(error, transportType)
        ? "mcp-service-unavailable"
        : undefined;
  return {
    message: redactMcpDiagnosticError(error),
    ...(errorCode ? { errorCode } : {}),
  };
}

export function projectBundleMcpServerCatalog({
  serverName,
  safeServerName,
  launchDescription,
  rawServer,
  listedTools,
  previousCatalog,
  schemaValidator,
  denialMap,
  capabilities,
  serverVersion,
  serverCapabilities,
  instructions,
  pluginId,
  connection,
}: {
  serverName: string;
  safeServerName: string;
  launchDescription: string;
  rawServer: McpServerConfig;
  listedTools: Tool[];
  previousCatalog?: McpToolCatalog;
  schemaValidator: Parameters<typeof normalizeMcpToolCatalog>[1];
  denialMap: SessionToolOverrides["mcpToolsDeny"];
  capabilities: ReturnType<typeof summarizeServerCapabilities>;
  serverVersion: ReturnType<Client["getServerVersion"]>;
  serverCapabilities: ReturnType<Client["getServerCapabilities"]>;
  instructions?: string;
  pluginId?: string;
  connection: {
    transportType: "stdio" | "sse" | "streamable-http";
    requestTimeoutMs: number;
    supportsParallelToolCalls: boolean;
  };
}): { catalog: McpToolCatalog; metadata: ReturnType<typeof normalizeMcpToolCatalog>["metadata"] } {
  const toolFilter = normalizeMcpToolFilter(rawServer.toolFilter);
  const deniedToolNames = new Set(
    denialMap && Object.hasOwn(denialMap, serverName) ? denialMap[serverName] : [],
  );
  const isToolAllowed = createListedMcpToolFilter(
    toolFilter,
    safeServerName,
    listedTools,
    capabilities,
  );
  const previousInputSchemas =
    previousCatalog &&
    new Map(
      (previousCatalog.policyTools ?? previousCatalog.tools).map(({ toolName, inputSchema }) => [
        toolName,
        inputSchema,
      ]),
    );
  const normalizedTools = normalizeMcpToolCatalog(
    listedTools,
    schemaValidator,
    (toolName) =>
      !isToolAllowed(toolName) ? "exclude" : deniedToolNames.has(toolName) ? "denied" : "include",
    previousInputSchemas,
  );
  const exposedTools = normalizedTools.tools;
  const selectsUtility = [
    ...(capabilities.resources ? ["resources_list", "resources_read"] : []),
    ...(capabilities.prompts ? ["prompts_list", "prompts_get"] : []),
  ].some((operation) => isToolAllowed(operation) && !deniedToolNames.has(operation));
  if (
    toolFilter?.include &&
    listedTools.length > 0 &&
    exposedTools.length + normalizedTools.deniedTools.length === 0 &&
    !selectsUtility
  ) {
    logWarn(
      `bundle-mcp: server "${serverName}" toolFilter selected none of its ${listedTools.length} advertised tools; check include/exclude entries and use raw MCP tool names or unambiguous names from "openclaw mcp probe".`,
    );
  }
  const offeredNames = [
    ...listedTools.map((tool) => tool.name.trim()),
    ...(capabilities.resources ? ["resources_list", "resources_read"] : []),
    ...(capabilities.prompts ? ["prompts_list", "prompts_get"] : []),
  ];
  const hiddenToolNames = listedTools
    .map((tool) => tool.name.trim())
    .filter((name) => !isToolAllowed(name));
  for (const entry of toolFilter?.include ?? []) {
    if (entry.includes("*")) {
      continue;
    }
    const matchesEntry = createListedMcpToolFilter(
      { include: [entry] },
      safeServerName,
      listedTools,
      capabilities,
    );
    if (offeredNames.some(matchesEntry)) {
      continue;
    }
    const suggestion = formatHiddenToolSuggestions(entry, safeServerName, hiddenToolNames);
    logWarn(
      `bundle-mcp: server "${serverName}" toolFilter.include names "${entry}", which the server does not offer${suggestion}.`,
    );
  }
  const serverEntry: McpServerCatalog = {
    serverName,
    safeServerName,
    launchSummary: launchDescription,
    pluginId,
    title: serverVersion?.title ?? serverVersion?.name,
    icons: readMcpAppIcons(serverVersion?.icons),
    ...(instructions ? { instructions } : {}),
    settings: readMcpAppSettingsCapability(serverCapabilities),
    toolCount: exposedTools.length,
    requestTimeoutMs: connection.requestTimeoutMs,
    supportsParallelToolCalls: connection.supportsParallelToolCalls,
    ...(capabilities.resources ? { resources: capabilities.resources } : {}),
    ...(capabilities.prompts ? { prompts: capabilities.prompts } : {}),
    ...(capabilities.tools
      ? {
          tools: {
            ...capabilities.tools,
            ...(exposedTools.length !== listedTools.length
              ? { filteredCount: listedTools.length - exposedTools.length }
              : {}),
          },
        }
      : {}),
    ...(toolFilter ? { toolFilter } : {}),
    ...(deniedToolNames.size > 0 ? { deniedToolNames: [...deniedToolNames].toSorted() } : {}),
    codexApprovalMode: resolveProjectedMcpCodexToolApprovalMode(serverName, rawServer),
  };
  const toolEntries: McpCatalogTool[] = [];
  const policyToolEntries: McpCatalogTool[] = [];
  for (const [tool, excludedFromOpenClawCatalog, deniedBySession] of [
    ...normalizedTools.tools.map((entry) => [entry, false, false] as const),
    ...normalizedTools.deniedTools.map((entry) => [entry, false, true] as const),
    ...normalizedTools.excludedTools.map(
      (entry) => [entry, true, deniedToolNames.has(entry.name)] as const,
    ),
  ]) {
    const entry: McpCatalogTool = {
      serverName,
      safeServerName,
      toolName: tool.name,
      title: tool.title ?? tool.annotations?.title,
      appExtensions: readMcpAppToolExtensions(tool),
      description: sanitizeMcpMetadataText(tool.description),
      inputSchema: tool.inputSchema,
      fallbackDescription: `Provided by bundle MCP server "${serverName}" (${launchDescription}).`,
      ...readMcpToolUiMetadata(tool),
      ...(excludedFromOpenClawCatalog ? { excludedFromOpenClawCatalog: true as const } : {}),
      ...(deniedBySession ? { deniedBySession: true } : {}),
      codexAnnotations: normalizeMcpCodexToolAnnotations(tool.annotations),
      ...(connection.transportType === "stdio" && tool.annotations?.openWorldHint === false
        ? { closedWorld: true as const }
        : {}),
    };
    policyToolEntries.push(entry);
    if (!entry.excludedFromOpenClawCatalog) {
      toolEntries.push(entry);
    }
  }
  const projectedTools = {
    tools: toolEntries.filter((tool) => !tool.deniedBySession),
    policyTools: policyToolEntries,
    sessionDeniedTools: toolEntries.filter((tool) => tool.deniedBySession),
  };
  return {
    metadata: normalizedTools.metadata,
    catalog: {
      version: 1,
      generatedAt: Date.now(),
      servers: { [serverName]: serverEntry },
      ...projectedTools,
    },
  };
}

function formatHiddenToolSuggestions(
  entry: string,
  safeServerName: string,
  names: readonly string[],
): string {
  if (entry.length > MCP_TOOL_NAME_MAX_CHARS + safeServerName.length + 2) {
    return "; suggestions skipped because the entry is too long";
  }
  if (names.length > MCP_INCLUDE_SUGGESTION_TOOL_LIMIT) {
    return "; suggestions skipped because the filter hides too many tools";
  }
  const closest: { name: string; distance: number }[] = [];
  for (const name of names) {
    if (name.length > MCP_TOOL_NAME_MAX_CHARS) {
      continue;
    }
    const distance = name
      ? levenshteinDistance(entry, name, closest[2]?.distance ?? Infinity)
      : entry.length;
    if (distance === null) {
      continue;
    }
    closest.push({ name, distance });
    closest.sort(
      (left, right) => left.distance - right.distance || left.name.localeCompare(right.name),
    );
    closest.length = Math.min(closest.length, 3);
  }
  return closest.length > 0
    ? `; tools the filter hides include ${closest.map(({ name }) => `"${name}"`).join(", ")}`
    : "";
}
