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
    const closest = hiddenToolNames
      .toSorted(
        (left, right) =>
          levenshteinDistance(entry, left) - levenshteinDistance(entry, right) ||
          left.localeCompare(right),
      )
      .slice(0, 3);
    logWarn(
      `bundle-mcp: server "${serverName}" toolFilter.include names "${entry}", which the server does not offer${closest.length > 0 ? `; tools the filter hides include ${closest.map((name) => `"${name}"`).join(", ")}` : ""}.`,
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
    ...(typeof rawServer.taintsTurn === "boolean" ? { taintsTurn: rawServer.taintsTurn } : {}),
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
      ...(rawServer.taintsTurn === false ||
      (rawServer.taintsTurn === undefined &&
        connection.transportType === "stdio" &&
        tool.annotations?.openWorldHint === false)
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
