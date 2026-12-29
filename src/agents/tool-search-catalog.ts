import { getPublishedRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import { stableStringify } from "@openclaw/normalization-core";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { generateSecureHex } from "../infra/secure-random.js";
import {
  classifyAgentToolSource,
  MCP_LISTED_INPUT_SCHEMA,
  getPluginToolMeta,
} from "../plugins/tool-metadata.js";
import {
  finalizeAgentToolAvailability,
  getAgentToolAvailabilityBinding,
  isAgentToolExecutionAvailable,
  isAgentToolRunPolicyDenied,
} from "./agent-tool-availability.js";
import { getAgentToolNodeInvocation } from "./agent-tool-metadata.js";
import type { HookContext } from "./agent-tools.before-tool-call.js";
import {
  isToolWrappedWithBeforeToolCallHook,
  rewrapToolWithBeforeToolCallHook,
  wrapToolWithBeforeToolCallHook,
} from "./agent-tools.before-tool-call.js";
import {
  getBeforeToolCallDiagnosticOptions,
  getBeforeToolCallHookContext,
  getBeforeToolCallSourceTool,
} from "./before-tool-call-metadata.js";
import { disposeCodeModeResults } from "./code-mode-results.js";
import { applyGatewayToolPolicy } from "./gateway-tool-policy.js";
import { participationToolMatcher } from "./participation-ceiling.js";
import { readToolInputHint, readToolOutputHint } from "./published-tool-schema-hints.js";
import type { ToolDefinition } from "./sessions/index.js";
import { isCoreCodingSurfaceToolName } from "./tool-catalog.js";
import { toolPolicyNames } from "./tool-operation-identity.js";
import { filterToolEntries } from "./tool-operation-policy.js";
import { createToolExecutionMatcher, normalizeToolPolicyName } from "./tool-policy-shared.js";
import { createFamilyVisibility, dispatchRepeatable } from "./tool-search-catalog-visibility.js";
import {
  getToolSearchCatalogDescriptors,
  prepareToolSearchCatalogDescriptors,
  type ToolSearchCatalogDescriptor,
} from "./tool-search-prepared-catalog.js";
import {
  TOOL_CALL_RAW_TOOL_NAME,
  TOOL_SEARCH_CONTROL_TOOL_NAMES,
  type CatalogSource,
  type CatalogVisibilityOptions,
} from "./tool-search-protocol.js";
import { bindDispatchRepeatArguments } from "./tool-search-repeat-arguments.js";
import { disposeToolSearchSchedule } from "./tool-search-scheduling.js";
import {
  createToolSearchSelectionMatcher,
  type ToolSearchSelection,
} from "./tool-search-selection.js";
import type {
  CatalogTool,
  ToolSearchCatalogApplyResult,
  ToolSearchCatalogCompactionParams,
  ToolSearchCatalogEntry,
  ToolSearchCatalogRef,
  ToolSearchCatalogSession,
  ToolSearchCatalogTelemetry,
  ToolSearchToolContext,
} from "./tool-search-types.js";
import { ToolInputError, type AnyAgentTool } from "./tools/common.js";

const catalogMetadata = new WeakMap<
  ToolSearchCatalogSession,
  {
    toolExecutionAllow?: readonly string[];
    directTools?: readonly AnyAgentTool[];
    directClientTools?: readonly CatalogTool[];
    pinnedMcpAliases?: ReadonlySet<string>;
  }
>();
const MAX_SEARCH_MCP_INSTRUCTIONS_CHARS = 512;
const MAX_TOOL_SEARCH_DESCRIBE_TEXT_CHARS = 20_000;
export const INCOMPLETE_INSTRUCTIONS_HINT =
  "Call tool_describe before use to load the complete server instructions.";
const UNRETRIEVABLE_INSTRUCTIONS_HINT =
  "Server instructions exceed the tool_describe response limit; only the visible excerpt can be returned.";

function compactMcpInstructions(instructions: string | undefined): string | undefined {
  if (!instructions || instructions.length <= MAX_SEARCH_MCP_INSTRUCTIONS_CHARS) {
    return instructions;
  }
  return `${truncateUtf16Safe(instructions, MAX_SEARCH_MCP_INSTRUCTIONS_CHARS - 3)}...`;
}

export const TOOL_DESCRIBE_OUTPUT_SCHEMA_OPTION = "includeRarelyNeededOutputSchema";
export const TOOL_DESCRIBE_OUTPUT_SCHEMA_OPTION_DESCRIPTION =
  "Rarely needed; leave unset. Adds the tool's full output schema, which can cost tens of thousands of characters of context. A call's result already shows its shape. Set true only when you must know the result shape before calling, for example to plan code over the result.";

export function omitDescribedOutputSchema<T extends { outputSchema?: unknown }>(
  described: T,
): Omit<T, "outputSchema"> {
  const { outputSchema: _outputSchema, ...rest } = described;
  return rest;
}

function discoveryInputSchema(entry: ToolSearchCatalogDescriptor) {
  return entry.listedMcpInputSchema === undefined ? entry.parameters : entry.listedMcpInputSchema;
}

export function describeToolSearchCatalogEntry(entry: ToolSearchCatalogDescriptor) {
  const { mcp, ...descriptor } = compactCatalogMetadata(entry, entry.mcp?.instructions);
  const output = toolSearchCatalogOutputHint(entry);
  return {
    ...descriptor,
    ...(output ? { output } : {}),
    ...(entry.listedMcpInputSchema === null
      ? {
          parameters: null,
          inputSchemaUnavailable: "The original MCP input schema is unavailable in this catalog.",
        }
      : { parameters: discoveryInputSchema(entry) ?? {} }),
    ...(entry.outputSchema ? { outputSchema: entry.outputSchema } : {}),
    ...(mcp ? { mcp } : {}),
  };
}

function instructionsHintForEntry(entry: ToolSearchCatalogDescriptor): string | undefined {
  const instructions = entry.mcp?.instructions;
  if (!instructions || instructions.length <= MAX_SEARCH_MCP_INSTRUCTIONS_CHARS) {
    return undefined;
  }
  if (instructions.length > MAX_TOOL_SEARCH_DESCRIBE_TEXT_CHARS) {
    return UNRETRIEVABLE_INSTRUCTIONS_HINT;
  }
  return JSON.stringify(omitDescribedOutputSchema(describeToolSearchCatalogEntry(entry))).length <=
    MAX_TOOL_SEARCH_DESCRIBE_TEXT_CHARS
    ? INCOMPLETE_INSTRUCTIONS_HINT
    : UNRETRIEVABLE_INSTRUCTIONS_HINT;
}

function sameCatalogDescriptors(
  previous: readonly ToolSearchCatalogEntry[],
  next: readonly ToolSearchCatalogEntry[],
): boolean {
  return (
    previous.length === next.length &&
    previous.every((entry, index) => sameCatalogDescriptor(entry, next[index]!))
  );
}

function sameCatalogDescriptor(a: ToolSearchCatalogEntry, b: ToolSearchCatalogEntry): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.source === b.source &&
      (a.sourceName ?? "") === (b.sourceName ?? "") &&
      a.name === b.name &&
      (a.label ?? "") === (b.label ?? "") &&
      a.description === b.description &&
      (a.directVisible === true) === (b.directVisible === true) &&
      a.deferredByPin === b.deferredByPin &&
      (a.requiresExactId === true) === (b.requiresExactId === true) &&
      (a.mcp === b.mcp || stableStringify(a.mcp) === stableStringify(b.mcp)) &&
      sameCatalogSchema(a.source, a.listedMcpInputSchema, b.listedMcpInputSchema) &&
      sameCatalogSchema(a.source, a.parameters, b.parameters) &&
      sameCatalogSchema(a.source, a.outputSchema, b.outputSchema))
  );
}

function sameCatalogSchema(source: CatalogSource, a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (source !== "openclaw") {
    return false;
  }
  const publishedA = getPublishedRuntimeToolInputSchema(a)?.fingerprint;
  const publishedB = getPublishedRuntimeToolInputSchema(b)?.fingerprint;
  return publishedA !== undefined || publishedB !== undefined
    ? publishedA === publishedB
    : stableStringify(a) === stableStringify(b);
}

export function prepareToolSearchCatalogExecutionTool(
  entry: ToolSearchCatalogEntry,
  options: { prepareInput?: boolean; validateInput?: boolean },
): CatalogTool {
  if (entry.source !== "openclaw") {
    return entry.tool;
  }
  // SAFETY: Only OpenClaw-owned catalog tools reach this point.
  const tool = entry.tool as AnyAgentTool;
  if (
    !options.validateInput &&
    !(options.prepareInput && typeof tool.prepareBeforeToolCallParams === "function")
  ) {
    return tool;
  }
  const wrapped = isToolWrappedWithBeforeToolCallHook(tool);
  if (wrapped) {
    if (!options.prepareInput) {
      return tool;
    }
    const source = getBeforeToolCallSourceTool(tool);
    if (
      (source &&
        source.parameters === tool.parameters &&
        source.resultContentSource === tool.resultContentSource &&
        tool.resultContentSource !== "network") ||
      getBeforeToolCallDiagnosticOptions(tool)?.protectNetworkErrors === false
    ) {
      return tool;
    }
  }
  const bindHook = wrapped ? rewrapToolWithBeforeToolCallHook : wrapToolWithBeforeToolCallHook;
  return bindHook(
    tool,
    undefined,
    options.prepareInput ? { protectNetworkErrors: false } : undefined,
  );
}

function toCatalogEntry(tool: CatalogTool, sourceOverride?: CatalogSource): ToolSearchCatalogEntry {
  const classified = classifyAgentToolSource(tool);
  const source = sourceOverride ?? classified.source;
  const sourceName = sourceOverride === "client" ? "client" : classified.sourceName;
  const listedMcpInputSchema =
    source === "mcp" &&
    classified.mcp?.operation === "tool" &&
    getPluginToolMeta(tool)?.pluginId === "bundle-mcp"
      ? (classified.mcp[MCP_LISTED_INPUT_SCHEMA] ?? null)
      : undefined;
  return {
    id: `${source}:${sourceName?.trim() || "core"}:${tool.name}`,
    source,
    sourceName,
    ...(source === "mcp" && classified.mcp ? { mcp: classified.mcp } : {}),
    ...(listedMcpInputSchema !== undefined ? { listedMcpInputSchema } : {}),
    name: tool.name,
    label: tool.label,
    description: tool.description ?? "",
    parameters: tool.parameters,
    ...(source === "openclaw" && (tool as AnyAgentTool).outputSchema
      ? { outputSchema: (tool as AnyAgentTool).outputSchema }
      : {}),
    tool,
  };
}

function shouldCatalogTool(tool: AnyAgentTool): boolean {
  return !TOOL_SEARCH_CONTROL_TOOL_NAMES.has(tool.name) && tool.catalogMode !== "direct-only";
}

export function usesPluginListingSlot(tool: AnyAgentTool) {
  const meta = getPluginToolMeta(tool);
  return (
    meta !== undefined &&
    (meta.alwaysLoadedRank !== undefined || (!meta.mcp && !getAgentToolNodeInvocation(tool)))
  );
}

export function isDirectVisibleCatalogTool(
  tool: AnyAgentTool,
  directToolNames: ReadonlySet<string>,
): boolean {
  const classified = classifyAgentToolSource(tool);
  return (
    classified.source === "openclaw" &&
    (directToolNames.has(tool.name) ||
      (isCoreCodingSurfaceToolName(tool.name) && classified.sourceName === "core"))
  );
}

const MAX_DIRECT_MCP_SCHEMA_BYTES = 8_192;

export function selectDirectMcpToolNames(
  tools: readonly CatalogTool[],
  pinnedToolNames: ReadonlySet<string> | undefined,
  selection?: ToolSearchSelection,
): Set<string> {
  const explicitPlacement = pinnedToolNames && (selection?.include || selection?.exclude);
  const nameCounts = new Map<string, number>();
  for (const tool of tools) {
    nameCounts.set(tool.name, (nameCounts.get(tool.name) ?? 0) + 1);
  }
  const mcpTools = tools.filter((tool) => {
    const { source, mcp } = classifyAgentToolSource(tool);
    return (
      source === "mcp" &&
      (explicitPlacement ||
        !mcp?.instructions ||
        (pinnedToolNames && getPluginToolMeta(tool)?.alwaysLoadedRank !== undefined)) &&
      nameCounts.get(tool.name) === 1
    );
  });
  if (pinnedToolNames) {
    return new Set(
      mcpTools.filter((tool) => pinnedToolNames.has(tool.name)).map((tool) => tool.name),
    );
  }
  let bytes = 0;
  for (const tool of mcpTools) {
    const { name, description, parameters } = tool;
    bytes += Buffer.byteLength(JSON.stringify({ name, description, parameters }), "utf8");
    if (bytes > MAX_DIRECT_MCP_SCHEMA_BYTES) {
      return new Set();
    }
  }
  return new Set(mcpTools.map((tool) => tool.name));
}

export function registerHeadlessToolSearchCatalog(params: {
  catalogRef: ToolSearchCatalogRef;
  tools: readonly AnyAgentTool[];
  hookContext?: HookContext;
}): void {
  const { catalogRef, tools } = params;
  const config = params.hookContext?.config ?? getRuntimeConfigSnapshot() ?? undefined;
  const hookContext = params.hookContext
    ? { ...params.hookContext, config }
    : config?.tools?.gatewayPolicy
      ? { config }
      : undefined;
  const entries = applyGatewayToolPolicy([...tools], config)
    .filter(shouldCatalogTool)
    .map((tool) => {
      const scopedTool = hookContext
        ? rewrapToolWithBeforeToolCallHook(tool, {
            ...getBeforeToolCallHookContext(tool),
            ...hookContext,
          })
        : tool;
      return toCatalogEntry(scopedTool);
    });
  registerToolSearchCatalog({ catalogRef, entries });
}

export function collectUniqueCatalogToolNames(tools: readonly AnyAgentTool[]): Set<string> {
  const nameCounts = new Map<string, number>();
  for (const tool of tools) {
    if (shouldCatalogTool(tool)) {
      nameCounts.set(tool.name, (nameCounts.get(tool.name) ?? 0) + 1);
    }
  }
  return new Set(
    Array.from(nameCounts)
      .filter(([, count]) => count === 1)
      .map(([name]) => name),
  );
}

export function setToolSearchPinnedMcpAliases(
  catalogRef: ToolSearchCatalogRef | undefined,
  aliases: ReadonlySet<string> | undefined,
): boolean {
  const current = catalogRef?.current;
  const metadata = current && catalogMetadata.get(current);
  if (!current || !metadata) {
    return false;
  }
  metadata.pinnedMcpAliases = aliases;
  if (!aliases) {
    return false;
  }
  return (
    current.entries.some((entry) => aliases.has(entry.name) && !entry.requiresExactId) ||
    metadata.directTools?.some(
      (tool) =>
        aliases.has(tool.name) &&
        shouldCatalogTool(tool) &&
        classifyAgentToolSource(tool).source === "mcp",
    ) === true
  );
}

function finalizeCatalogAvailability(
  entries: ToolSearchCatalogEntry[],
  toolExecutionAllow?: readonly string[],
  directTools: readonly AnyAgentTool[] = [],
  directClientTools: readonly CatalogTool[] = [],
  pinnedMcpAliases?: ReadonlySet<string>,
  owner?: ToolSearchCatalogRef,
): ToolSearchCatalogEntry[] {
  const clientNames =
    owner?.directClientToolNames && directClientTools.length
      ? new Set(directClientTools.map((t) => normalizeToolPolicyName(t.name)))
      : undefined;
  const orderedEntries = entries.toSorted((a, b) => a.id.localeCompare(b.id));
  const directNames = new Set(
    [...directTools.filter(shouldCatalogTool), ...directClientTools].map((tool) => tool.name),
  );
  const tools = [
    ...directTools,
    ...orderedEntries
      .toSorted((a, b) => Number(a.source === "client") - Number(b.source === "client"))
      .map((entry) => entry.tool),
    ...directClientTools,
  ];
  finalizeAgentToolAvailability(tools, { toolExecutionAllow });
  orderedEntries.forEach((entry, index) => {
    const requiresExactId =
      directNames.has(entry.name) ||
      pinnedMcpAliases?.has(entry.name) === true ||
      (clientNames?.has(normalizeToolPolicyName(entry.name)) === true &&
        owner?.displacedPluginNames?.has(entry.name) === true);
    if (
      entry.parameters !== entry.tool.parameters ||
      entry.description !== entry.tool.description ||
      (entry.requiresExactId === true) !== requiresExactId
    ) {
      orderedEntries[index] = {
        ...entry,
        parameters: entry.tool.parameters,
        description: entry.tool.description ?? "",
        requiresExactId,
      };
    }
  });
  return orderedEntries;
}

function registerToolSearchCatalog(params: {
  catalogRef: ToolSearchCatalogRef;
  entries: ToolSearchCatalogEntry[];
  mode?: "append" | "reuse";
  replaceSource?: CatalogSource;
  toolExecutionAllow?: readonly string[];
  directTools?: readonly AnyAgentTool[];
  directClientTools?: readonly CatalogTool[];
}): boolean {
  const existing = params.catalogRef.current;
  const metadata = existing && catalogMetadata.get(existing);
  const prior = params.mode === "append" ? existing : undefined;
  const priorMetadata = prior && metadata;
  const toolExecutionAllow = prior ? priorMetadata?.toolExecutionAllow : params.toolExecutionAllow;
  const directTools = params.directTools ?? priorMetadata?.directTools;
  const directClientTools = params.directClientTools ?? priorMetadata?.directClientTools;
  const byId = new Map(
    (prior?.entries ?? [])
      .filter((entry) => entry.source !== params.replaceSource)
      .map((entry) => [entry.id, entry]),
  );
  for (const entry of params.entries) {
    byId.set(entry.id, entry);
  }
  const entries = finalizeCatalogAvailability(
    Array.from(byId.values()),
    toolExecutionAllow,
    directTools,
    directClientTools,
    metadata?.pinnedMcpAliases,
    params.catalogRef,
  );
  const publication = prepareToolSearchCatalogDescriptors(entries);
  const sameRunCatalog =
    params.mode === "reuse" &&
    existing &&
    metadata &&
    (metadata.toolExecutionAllow === toolExecutionAllow ||
      (metadata.toolExecutionAllow !== undefined &&
        toolExecutionAllow !== undefined &&
        metadata.toolExecutionAllow.length === toolExecutionAllow.length &&
        metadata.toolExecutionAllow.every((name, index) => name === toolExecutionAllow[index]))) &&
    (getToolSearchCatalogDescriptors(existing.entries) === publication.prepared ||
      sameCatalogDescriptors(existing.entries, entries));
  const directOnlyToolNames = new Set(
    [...(directTools ?? []), ...(directClientTools ?? [])].map((tool) => tool.name),
  );
  const nextMetadata = {
    toolExecutionAllow,
    directTools,
    directClientTools,
    pinnedMcpAliases: metadata?.pinnedMcpAliases,
  };
  params.catalogRef.directOnlyToolNames = directOnlyToolNames;
  params.catalogRef.baselineDirectOnlyToolNames = directOnlyToolNames;
  if (existing && sameRunCatalog) {
    existing.entries = entries;
    catalogMetadata.set(existing, nextMetadata);
    return true;
  }
  const next = {
    entries,
    counterScope: prior?.counterScope ?? generateSecureHex(12),
    searchCount: prior?.searchCount ?? 0,
    describeCount: prior?.describeCount ?? 0,
    callCount: prior?.callCount ?? 0,
  };
  catalogMetadata.set(next, nextMetadata);
  params.catalogRef.current = next;
  if (!prior) {
    disposeCodeModeResults(params.catalogRef);
  }
  delete params.catalogRef.closedTelemetry;
  return publication.reused;
}

export function clearToolSearchCatalog(params: { catalogRef?: ToolSearchCatalogRef }): void {
  if (params.catalogRef) {
    if (params.catalogRef.current) {
      params.catalogRef.closedTelemetry = getTelemetry(params.catalogRef.current);
      const metadata = catalogMetadata.get(params.catalogRef.current);
      finalizeAgentToolAvailability(
        [
          ...params.catalogRef.current.entries.map((entry) => entry.tool),
          ...(metadata?.directTools ?? []),
          ...(metadata?.directClientTools ?? []),
        ],
        {
          toolExecutionAllow: [],
        },
      );
    }
    params.catalogRef.current = undefined;
    delete params.catalogRef.directOnlyToolNames;
    delete params.catalogRef.baselineDirectOnlyToolNames;
    disposeCodeModeResults(params.catalogRef);
    disposeToolSearchSchedule(params.catalogRef);
    params.catalogRef.onDispose?.forEach((dispose) => dispose());
    delete params.catalogRef.onDispose;
  }
}

export function restrictToolSearchCatalog(params: {
  catalogRef?: ToolSearchCatalogRef;
  allowedToolNames: ReadonlySet<string>;
  allowedDirectToolNames?: ReadonlySet<string>;
  baselineEntries?: readonly ToolSearchCatalogEntry[];
}): number {
  const owner = params.catalogRef;
  const current = owner?.current;
  if (!owner || !current) {
    return 0;
  }
  const metadata = catalogMetadata.get(current);
  const allowedDirectToolNames = params.allowedDirectToolNames ?? params.allowedToolNames;
  const entries = finalizeCatalogAvailability(
    (params.baselineEntries ?? current.entries).filter((entry) =>
      params.allowedToolNames.has(entry.name),
    ),
    metadata?.toolExecutionAllow,
    metadata?.directTools?.filter((tool) => allowedDirectToolNames.has(tool.name)),
    metadata?.directClientTools?.filter((tool) => allowedDirectToolNames.has(tool.name)),
    metadata?.pinnedMcpAliases,
    owner,
  );
  if (
    entries.length === current.entries.length &&
    entries.every((entry, index) => entry === current.entries[index])
  ) {
    return entries.length;
  }
  current.entries = entries;
  disposeCodeModeResults(owner);
  return entries.length;
}

export function resolveCatalog(ctx: ToolSearchToolContext): ToolSearchCatalogSession {
  const catalog = ctx.catalogRef?.current;
  if (!catalog) {
    throw new ToolInputError("Tool Search catalog is unavailable for this run.");
  }
  const participationCeiling = ctx.pluginExecutionAuthority?.participationCeiling;
  if (participationCeiling) {
    const matches = participationToolMatcher(
      catalog.entries.map((entry) => entry.tool),
      participationCeiling,
      getPluginToolMeta,
    );
    const permitted = new Map(
      filterToolEntries(
        catalog.entries,
        (entry) => entry.tool,
        (entry, tool) => ({ ...entry, tool }),
        matches,
      ).map((entry) => [entry.id, entry]),
    );
    const entries = catalog.entries.flatMap((entry) => {
      const allowed = permitted.get(entry.id);
      return allowed
        ? [allowed]
        : entry.source !== "client" && !isAgentToolExecutionAvailable(entry.tool)
          ? [entry]
          : [];
    });
    if (
      entries.length !== catalog.entries.length ||
      entries.some((entry, i) => entry !== catalog.entries[i])
    ) {
      catalog.entries = entries;
    }
  }
  return catalog;
}

function getTelemetry(catalog: ToolSearchCatalogSession): ToolSearchCatalogTelemetry {
  const sources: Record<CatalogSource, number> = { openclaw: 0, mcp: 0, client: 0 };
  for (const entry of catalog.entries) {
    sources[entry.source] += 1;
  }
  return {
    catalogSize: catalog.entries.length,
    sources,
    counterScope: catalog.counterScope,
    searchCount: catalog.searchCount,
    describeCount: catalog.describeCount,
    callCount: catalog.callCount,
  };
}

export function readToolSearchCatalogTelemetry(
  ctx: ToolSearchToolContext,
): ToolSearchCatalogTelemetry {
  const closed = ctx.catalogRef?.closedTelemetry;
  if (!ctx.catalogRef?.current && closed) {
    return { ...closed, sources: { ...closed.sources } };
  }
  return getTelemetry(resolveCatalog(ctx));
}

export function visibleCatalogEntries(
  catalog: ToolSearchCatalogSession,
  options?: CatalogVisibilityOptions,
): ToolSearchCatalogEntry[] {
  const { includeMcp, allowedIds } = options ?? {};
  if (includeMcp !== false && !allowedIds) {
    return catalog.entries;
  }
  return catalog.entries.filter(
    (entry) =>
      (includeMcp !== false || entry.source !== "mcp") && (!allowedIds || allowedIds.has(entry.id)),
  );
}

export function toolSearchCatalogInputHint(entry: ToolSearchCatalogDescriptor) {
  return entry.source === "client" ? "unknown" : readToolInputHint(discoveryInputSchema(entry));
}

export function toolSearchCatalogOutputHint(entry: ToolSearchCatalogDescriptor) {
  return entry.source === "openclaw" ? readToolOutputHint(entry.outputSchema) : undefined;
}

function compactCatalogMetadata(entry: ToolSearchCatalogDescriptor, instructions?: string) {
  const mcp = entry.mcp
    ? {
        serverName: entry.mcp.serverName,
        safeServerName: entry.mcp.safeServerName,
        toolName: entry.mcp.toolName,
        operation: entry.mcp.operation,
        ...(instructions ? { instructions } : {}),
      }
    : undefined;
  return {
    id: entry.id,
    source: entry.source,
    sourceName: entry.sourceName,
    ...(mcp ? { mcp } : {}),
    name: entry.name,
    label: entry.label,
    description: entry.description,
  };
}

export function compactToolSearchCatalogEntry(entry: ToolSearchCatalogDescriptor) {
  const output = toolSearchCatalogOutputHint(entry);
  const instructionsHint = instructionsHintForEntry(entry);
  return {
    ...compactCatalogMetadata(entry, compactMcpInstructions(entry.mcp?.instructions)),
    input: toolSearchCatalogInputHint(entry),
    ...(instructionsHint ? { instructionsHint } : {}),
    ...(output ? { output } : {}),
  };
}

export function createToolSearchCatalogRef(): ToolSearchCatalogRef {
  return {};
}

export function applyToolCatalogCompaction(
  params: ToolSearchCatalogCompactionParams,
): ToolSearchCatalogApplyResult {
  const config =
    params.toolHookContext?.config ?? params.config ?? getRuntimeConfigSnapshot() ?? undefined;
  const hasGatewayPolicy = Boolean(config?.tools?.gatewayPolicy);
  const toolHookContext = params.toolHookContext
    ? params.toolHookContext.config === config
      ? params.toolHookContext
      : { ...params.toolHookContext, config }
    : hasGatewayPolicy
      ? { config }
      : undefined;
  const hookFields = toolHookContext ? Object.entries(toolHookContext) : [];
  const bindHook = (tool: AnyAgentTool, force: boolean) => {
    const bound = getBeforeToolCallHookContext(tool);
    if (
      !toolHookContext ||
      (!force &&
        getBeforeToolCallSourceTool(tool) &&
        bound &&
        (bound === toolHookContext ||
          hookFields.every(([key, value]) => Object.is(Reflect.get(bound, key), value))))
    ) {
      return tool;
    }
    return rewrapToolWithBeforeToolCallHook(tool, { ...bound, ...toolHookContext });
  };
  const tools = applyGatewayToolPolicy(params.tools, config, (tool, schemaChanged) =>
    bindHook(tool, schemaChanged || Boolean(getAgentToolAvailabilityBinding(tool))),
  );
  const controlToolNames = new Set(
    params.enabled
      ? tools.filter((tool) => params.isVisibleControlTool(tool)).map((tool) => tool.name)
      : [],
  );
  const catalogRef = params.catalogRef;
  if (controlToolNames.size === 0 || !catalogRef) {
    return {
      tools: params.enabled
        ? tools.filter((tool) => !TOOL_SEARCH_CONTROL_TOOL_NAMES.has(tool.name))
        : tools,
      compacted: false,
      catalogToolCount: 0,
      catalogRegistered: false,
      catalogReused: false,
    };
  }

  const pinnedMcpToolNames = catalogRef.sessionPinnedToolNames
    ? selectDirectMcpToolNames(tools, catalogRef.sessionPinnedToolNames, params.selection)
    : new Set<string>();
  const visible: AnyAgentTool[] = [];
  const directTools: AnyAgentTool[] = [];
  const catalog: ToolSearchCatalogEntry[] = [];
  const selected = createToolSearchSelectionMatcher(params.selection);
  const aliases = catalogRef.current && catalogMetadata.get(catalogRef.current)?.pinnedMcpAliases;
  const catalogsTool = (tool: AnyAgentTool) => {
    if (!shouldCatalogTool(tool) || params.shouldCatalogTool?.(tool) === false) {
      return false;
    }
    const { source } = classifyAgentToolSource(tool);
    return (
      (source === "mcp" && aliases?.has(tool.name)) ||
      (params.selectPluginTools !== undefined &&
        ((getPluginToolMeta(tool)?.alwaysLoadedRank !== undefined &&
          catalogRef.directClientToolNames?.has(tool.name) === true) ||
          (usesPluginListingSlot(tool) &&
            catalogRef.hasSessionToolListing === true &&
            !catalogRef.sessionPinnedToolNames?.has(tool.name)))) ||
      selected({ source, name: tool.name })
    );
  };
  const isDirectVisible = createFamilyVisibility({
    tools,
    catalogsTool,
    isVisibleCatalogTool: params.isVisibleCatalogTool,
  });
  const directPlacement = (tool: AnyAgentTool, requested: boolean) =>
    (requested && !catalogRef.hasSessionToolListing) ||
    (catalogRef.sessionPinnedToolNames?.has(tool.name) === true &&
      !controlToolNames.has(tool.name) &&
      (classifyAgentToolSource(tool).source !== "mcp" || pinnedMcpToolNames.has(tool.name)));
  let pluginDefaults: ReadonlySet<string> | undefined;
  if (params.selectPluginTools && !catalogRef.hasSessionToolListing) {
    const marked = tools.filter((tool) => getPluginToolMeta(tool)?.alwaysLoadedRank !== undefined);
    if (marked.length) {
      const unique = collectUniqueCatalogToolNames(tools);
      const allowed = params.toolExecutionAllow
        ? createToolExecutionMatcher(params.toolExecutionAllow)
        : undefined;
      const direct = new Set<string>();
      const clients =
        catalogRef.directClientToolNames &&
        new Set(Array.from(catalogRef.directClientToolNames, normalizeToolPolicyName));
      const required = (tool: AnyAgentTool) =>
        !catalogsTool(tool) || directPlacement(tool, isDirectVisible(tool));
      const project = catalogRef.resolvePluginNames?.(tools, required);
      const published = project?.(marked.filter((t) => !required(t)).map((t) => t.name));
      const eligible = marked.filter((tool) => {
        if (published?.get(tool.name)?.length === 0) {
          return false;
        }
        if (required(tool)) {
          direct.add(tool.name);
          return true;
        }
        return (
          unique.has(tool.name) &&
          !(getPluginToolMeta(tool)?.mcp
            ? clients?.has(normalizeToolPolicyName(tool.name))
            : catalogRef.directClientToolNames?.has(tool.name)) &&
          (isAgentToolExecutionAvailable(tool) || isAgentToolRunPolicyDenied(tool)) &&
          (!allowed || toolPolicyNames(tool).some(allowed))
        );
      });
      const ordered = eligible.some((t) => getPluginToolMeta(t)?.mcp)
        ? eligible
            .map((tool) => ({ tool, id: toCatalogEntry(tool).id }))
            .toSorted((a, b) => a.id.localeCompare(b.id))
            .map((t) => t.tool)
        : eligible;
      const chosen = params.selectPluginTools(ordered, direct, published, project);
      pluginDefaults = new Set(chosen);
      if (project) {
        const pinned = new Set(aliases);
        for (const [name, live] of project(chosen)) {
          for (const alias of live) {
            if (alias !== name) {
              pinned.add(alias);
            }
          }
        }
        const folded = new Set(Array.from(pinned, normalizeToolPolicyName));
        for (const tool of tools) {
          if (folded.has(normalizeToolPolicyName(tool.name))) {
            pinned.add(tool.name);
          }
        }
        setToolSearchPinnedMcpAliases(catalogRef, pinned);
      }
    }
  }
  for (const tool of tools) {
    if (params.isVisibleControlTool(tool)) {
      visible.push(
        toolHookContext && !isToolWrappedWithBeforeToolCallHook(tool)
          ? wrapToolWithBeforeToolCallHook(tool, toolHookContext)
          : tool,
      );
      continue;
    }
    if (TOOL_SEARCH_CONTROL_TOOL_NAMES.has(tool.name)) {
      continue;
    }
    if (catalogsTool(tool)) {
      const defaultDirect = isDirectVisible(tool) || pluginDefaults?.has(tool.name) === true;
      const directVisible = directPlacement(tool, defaultDirect);
      const entry = toCatalogEntry(tool);
      if (entry.source !== "client" && toolHookContext) {
        entry.tool = bindHook(tool, Boolean(getAgentToolAvailabilityBinding(tool)));
      }
      // A complete saved listing cannot grow mid-session. Keep newly
      // available direct tools discoverable in the turn's deferred list.
      entry.directVisible = directVisible;
      if (defaultDirect && !directVisible) {
        entry.deferredByPin = true;
      }
      catalog.push(entry);
      if (!directVisible) {
        continue;
      }
    } else {
      directTools.push(tool);
    }
    visible.push(tool);
  }
  const catalogReused = registerToolSearchCatalog({
    catalogRef,
    entries: catalog,
    mode: "reuse",
    toolExecutionAllow: params.toolExecutionAllow,
    directTools,
  });
  const dispatcher = visible.find((tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME);
  if (dispatcher) {
    dispatcher.repeatable = dispatchRepeatable(catalog);
    bindDispatchRepeatArguments(dispatcher, catalogRef);
  }
  return {
    tools: visible,
    ...(pluginDefaults?.size ? { promotedToolNames: pluginDefaults } : {}),
    compacted: catalog.length > 0,
    catalogToolCount: catalog.length,
    catalogRegistered: true,
    catalogReused,
  };
}

export function addClientToolsToToolCatalog(params: {
  tools: ToolDefinition[];
  reservedMcpNames?: readonly string[];
  enabled: boolean;
  catalogRef?: ToolSearchCatalogRef;
  selection?: ToolSearchSelection;
}): {
  tools: ToolDefinition[];
  compacted: boolean;
  catalogToolCount: number;
  catalogReused: boolean;
} {
  const catalogRef = params.catalogRef;
  if (!catalogRef?.current) {
    return { tools: params.tools, compacted: false, catalogToolCount: 0, catalogReused: false };
  }
  const selected = createToolSearchSelectionMatcher(params.selection);
  const entries: ToolSearchCatalogEntry[] = [];
  const visible: ToolDefinition[] = [];
  for (const tool of params.tools) {
    if (params.enabled && selected({ source: "client", name: tool.name })) {
      entries.push(toCatalogEntry(tool, "client"));
    } else {
      visible.push(tool);
    }
  }
  if (
    entries.length === 0 &&
    params.tools.length === 0 &&
    !catalogRef.current.entries.some((entry) => entry.source === "client") &&
    !catalogMetadata.get(catalogRef.current)?.directClientTools?.length
  ) {
    return { tools: params.tools, compacted: false, catalogToolCount: 0, catalogReused: false };
  }
  const metadata = catalogMetadata.get(catalogRef.current);
  if (metadata && params.reservedMcpNames?.length && entries.length) {
    const reserved = new Set(params.reservedMcpNames.map(normalizeToolPolicyName));
    const collisions = entries
      .map((entry) => entry.name)
      .filter((name) => reserved.has(normalizeToolPolicyName(name)));
    if (collisions.length) {
      metadata.pinnedMcpAliases = new Set([...(metadata.pinnedMcpAliases ?? []), ...collisions]);
    }
  }
  const catalogReused = registerToolSearchCatalog({
    catalogRef,
    entries,
    mode: "append",
    replaceSource: "client",
    directClientTools: visible,
  });
  return {
    tools: visible,
    compacted: entries.length > 0,
    catalogToolCount: entries.length,
    catalogReused,
  };
}
