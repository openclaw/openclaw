import { selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { isAgentToolExecutionAvailable } from "./agent-tool-availability.js";
import { applyCodeModeCatalog } from "./code-mode.js";
import { isLocalModelLeanEnabled } from "./local-model-lean.js";
import type { EmbeddedRunTrigger } from "./run-trigger.js";
import type { AgentRuntimePlan } from "./runtime-plan/types.js";
import { isDirectVisibleCatalogTool, selectDirectMcpToolNames } from "./tool-search-catalog.js";
import type { ToolSearchConfig } from "./tool-search-protocol.js";
import { applyToolSchemaDirectoryCatalog, applyToolSearchCatalog } from "./tool-search.js";
import type { AnyAgentTool } from "./tools/common.js";

export type AgentToolSurfacePlanParams = {
  runtimePlan?: Pick<AgentRuntimePlan, "modelProfile">;
  config?: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
  forceDirectMessageTool: boolean;
  model?: { id?: string; api?: string; compat?: unknown; toolSearchMode?: "tools" | false };
  modelProvider?: string;
  modelId?: string;
  codeModeOverride?: boolean | "auto";
  disableToolSearch?: true;
  /** Restore only the restricted catalog of a memory flush on its source's dispatcher pin. */
  memoryFlushDispatcher?: "tool-search" | "code-mode";
  toolsEnabled: boolean;
  disableTools?: boolean;
  isRawModelRun: boolean;
  toolsAllow?: readonly string[];
  trigger?: EmbeddedRunTrigger;
};

export function selectAgentToolSurfaceRuntimeConfig(
  params: AgentToolSurfacePlanParams,
  privateMessageOnly: boolean,
) {
  // Select before overlay cloning; cloning source config first loses snapshot identity and can
  // reintroduce unresolved SecretRefs into plugin tool factories.
  const runtimeConfig = selectLiveRuntimeConfig(params.config);
  const selectedToolConfig: OpenClawConfig | undefined =
    privateMessageOnly ||
    runtimeConfig?.tools?.toolSearch !== undefined ||
    (params.model?.toolSearchMode !== "tools" &&
      !isLocalModelLeanEnabled({ ...params, config: runtimeConfig }))
      ? runtimeConfig
      : {
          ...runtimeConfig,
          tools: {
            ...runtimeConfig?.tools,
            toolSearch: { enabled: true, mode: "tools", searchDefaultLimit: 5, maxSearchLimit: 10 },
          },
        };
  return { runtimeConfig, selectedToolConfig };
}

const PLUGIN_ALWAYS_LOADED_TOOL_BYTES = 13_000;
const log = createSubsystemLogger("agents/tool-surface");
let lastOverBudgetWarning: string | undefined;

/**
 * Each plugin gets an equal share of the budget. Plugins asking for less go first, so the share they
 * leave unused goes to the others. Inside a plugin, tools are offered in the order its manifest lists
 * them in `contracts.tools`. A tool that does not fit what is left of its plugin's share loads only if
 * bytes are still free after every plugin had its turn; otherwise it stays deferred.
 */
function selectAlwaysLoadedPluginToolNames(
  tools: readonly AnyAgentTool[],
  directToolNames: ReadonlySet<string>,
): string[] {
  let remaining = PLUGIN_ALWAYS_LOADED_TOOL_BYTES;
  let unassignedReservedBytes = 0;
  const requests = new Map<
    string,
    { queue: { name: string; bytes: number; rank: number }[]; reservedBytes: number }
  >();
  for (const tool of tools) {
    const meta = getPluginToolMeta(tool);
    if (meta?.alwaysLoadedRank !== undefined) {
      const { name, description, parameters } = tool;
      const bytes = Buffer.byteLength(JSON.stringify({ name, description, parameters }));
      const pluginId = meta.alwaysLoadedPluginId ?? meta.pluginId;
      let request = requests.get(pluginId);
      if (!request) {
        request = { queue: [], reservedBytes: 0 };
        requests.set(pluginId, request);
      }
      if (tool.catalogMode === "direct-only" || isDirectVisibleCatalogTool(tool, directToolNames)) {
        request.reservedBytes += bytes;
        unassignedReservedBytes += bytes;
        remaining -= bytes;
      } else {
        request.queue.push({ name, bytes, rank: meta.alwaysLoadedRank });
      }
    }
  }
  const queues = [...requests]
    .map(([pluginId, { queue, reservedBytes }]) => ({
      pluginId,
      queue: queue.toSorted((a, b) => a.rank - b.rank),
      reservedBytes,
      bytes: reservedBytes + queue.reduce((sum, request) => sum + request.bytes, 0),
    }))
    .toSorted((a, b) => a.bytes - b.bytes || (a.pluginId < b.pluginId ? -1 : 1));
  const loaded: string[] = [];
  const skipped: { name: string; bytes: number }[] = [];
  for (const [index, { queue, reservedBytes }] of queues.entries()) {
    let share = Math.min(
      remaining,
      (remaining + unassignedReservedBytes) / (queues.length - index) - reservedBytes,
    );
    unassignedReservedBytes -= reservedBytes;
    for (const request of queue) {
      if (request.bytes <= share) {
        share -= request.bytes;
        remaining -= request.bytes;
        loaded.push(request.name);
      } else {
        skipped.push(request);
      }
    }
  }
  const deferred: string[] = [];
  for (const request of skipped) {
    if (request.bytes <= remaining) {
      remaining -= request.bytes;
      loaded.push(request.name);
    } else {
      deferred.push(request.name);
    }
  }
  const warning = deferred.join(", ");
  if (warning && warning !== lastOverBudgetWarning) {
    lastOverBudgetWarning = warning;
    log.warn(`Plugin tools over the always-loaded budget stay deferred and searchable: ${warning}`);
  }
  return loaded;
}

type CodeModeCatalogParams = Parameters<typeof applyCodeModeCatalog>[0];
type ApplyAgentToolSurfaceCatalogParams = Omit<CodeModeCatalogParams, "directToolNames"> & {
  model?: AgentToolSurfacePlanParams["model"];
  /** Keep the selected host configuration for Tool Search catalog hooks and gateway tool policy. */
  toolSearchRuntimeConfig: OpenClawConfig | undefined;
  codeModeControlsEnabled: boolean;
  toolSearchConfig: ToolSearchConfig;
};

export function selectAgentToolSurfaceDirectToolNames({
  codeModeControlsEnabled,
  toolSearchConfig,
  model,
  config,
  tools,
  catalogRef,
  establishingPin = false,
}: Pick<
  ApplyAgentToolSurfaceCatalogParams,
  "codeModeControlsEnabled" | "toolSearchConfig" | "model" | "config" | "tools" | "catalogRef"
> & { establishingPin?: boolean }): string[] {
  const directToolNames = codeModeControlsEnabled ? ["message"] : ["message", "progress_card"];
  let smallMcpToolNames: ReadonlySet<string> = new Set();
  if (!codeModeControlsEnabled && config?.tools?.toolSearch === undefined) {
    if (tools.some((tool) => tool.name === "web_search" && isAgentToolExecutionAvailable(tool))) {
      directToolNames.push("web_search");
    }
    if (model?.api === "ollama" && model.toolSearchMode === "tools") {
      directToolNames.push("web_fetch", "memory_search", "memory_get");
    }
  }
  if (
    codeModeControlsEnabled ||
    (toolSearchConfig.enabled && !toolSearchConfig.include && !toolSearchConfig.exclude)
  ) {
    if (establishingPin && !codeModeControlsEnabled && toolSearchConfig.mode === "tools") {
      smallMcpToolNames = selectDirectMcpToolNames(tools, undefined);
      directToolNames.push(...smallMcpToolNames);
    }
    if (catalogRef?.sessionPinnedToolNames === undefined) {
      directToolNames.push(...selectAlwaysLoadedPluginToolNames(tools, new Set(directToolNames)));
    }
  }
  if (establishingPin) {
    const selected = new Set(directToolNames);
    return tools
      .filter(
        (tool) =>
          tool.catalogMode === "direct-only" ||
          (selected.has(tool.name) && isDirectVisibleCatalogTool(tool, selected)) ||
          smallMcpToolNames.has(tool.name),
      )
      .map((tool) => tool.name);
  }
  return directToolNames;
}

export function applyAgentToolSurfaceCatalog({
  codeModeControlsEnabled,
  toolSearchConfig,
  toolSearchRuntimeConfig,
  model,
  ...catalogParams
}: ApplyAgentToolSurfaceCatalogParams) {
  const applyCatalog = codeModeControlsEnabled
    ? applyCodeModeCatalog
    : toolSearchConfig.mode === "directory"
      ? applyToolSchemaDirectoryCatalog
      : applyToolSearchCatalog;
  const directToolNames = selectAgentToolSurfaceDirectToolNames({
    ...catalogParams,
    codeModeControlsEnabled,
    toolSearchConfig,
    model,
  });
  return applyCatalog({
    ...catalogParams,
    config: codeModeControlsEnabled ? catalogParams.config : toolSearchRuntimeConfig,
    toolSearchConfig,
    directToolNames,
  });
}
