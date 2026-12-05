/** Projects MCP catalog metadata without owning transport or catalog lifetime. */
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
import {
  readMcpToolUiMetadata,
  sanitizeMcpMetadataText,
  summarizeServerCapabilities,
} from "./mcp-metadata.js";
import { createListedMcpToolFilter, normalizeMcpToolFilter } from "./mcp-tool-filter.js";
import { normalizeMcpToolCatalog } from "./mcp-tool-metadata.js";

const MCP_INCLUDE_SUGGESTION_TOOL_LIMIT = 1024;
const MCP_TOOL_NAME_MAX_CHARS = 128;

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
  // Empty includes often mean a mistyped name. Session denials and selected
  // resource/prompt utilities are intentional selections, not filter mistakes.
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
  // A server that renames a tool leaves the old exact include entry matching nothing, while
  // the include list hides the new name. Name both so the fix needs no guessing.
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
  // Bound the work like read-miss suggestions; SEP-986 says MCP tool names should be <= 128 chars.
  // Entries may be probe aliases, so allow the `<server>__` prefix on top.
  if (entry.length > MCP_TOOL_NAME_MAX_CHARS + safeServerName.length + 2) {
    return "; suggestions skipped because the entry is too long";
  }
  if (names.length > MCP_INCLUDE_SUGGESTION_TOOL_LIMIT) {
    return "; suggestions skipped because the filter hides too many tools";
  }
  // Keep the three closest; once there are three, skip names that cannot beat the third.
  const closest: { name: string; distance: number }[] = [];
  for (const name of names) {
    if (name.length > MCP_TOOL_NAME_MAX_CHARS) {
      continue;
    }
    // The bounded overload reports an empty name as a miss; score it as the unbounded one does.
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
