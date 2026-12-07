import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { applyCodeModeCatalog } from "./code-mode.js";
import type { ToolSearchConfig } from "./tool-search-protocol.js";
import { applyToolSchemaDirectoryCatalog, applyToolSearchCatalog } from "./tool-search.js";
import type { AnyAgentTool } from "./tools/common.js";

const PLUGIN_ALWAYS_LOADED_TOOL_BYTES = 8_000;
const log = createSubsystemLogger("agents/tool-surface");
let lastOverBudgetWarning: string | undefined;

/**
 * Each plugin gets an equal share of the budget. Plugins asking for less go first, so the share they
 * leave unused goes to the others. Inside a plugin, tools are offered in the order its manifest lists
 * them in `contracts.tools`. A tool that does not fit what is left of its plugin's share loads only if
 * bytes are still free after every plugin had its turn; otherwise it stays deferred.
 */
function selectAlwaysLoadedPluginToolNames(tools: readonly AnyAgentTool[]): string[] {
  const requests = new Map<string, { name: string; bytes: number; rank: number }[]>();
  for (const tool of tools) {
    const meta = getPluginToolMeta(tool);
    if (meta?.alwaysLoadedRank !== undefined) {
      const { name, description, parameters } = tool;
      const bytes = Buffer.byteLength(JSON.stringify({ name, description, parameters }));
      const request = { name, bytes, rank: meta.alwaysLoadedRank };
      requests.set(meta.pluginId, [...(requests.get(meta.pluginId) ?? []), request]);
    }
  }
  const queues = [...requests]
    .map(([pluginId, queue]) => ({
      pluginId,
      queue: queue.toSorted((a, b) => a.rank - b.rank),
      bytes: queue.reduce((sum, request) => sum + request.bytes, 0),
    }))
    .toSorted((a, b) => a.bytes - b.bytes || (a.pluginId < b.pluginId ? -1 : 1));
  const loaded: string[] = [];
  const skipped: { name: string; bytes: number }[] = [];
  let remaining = PLUGIN_ALWAYS_LOADED_TOOL_BYTES;
  for (const [index, { queue }] of queues.entries()) {
    let share = remaining / (queues.length - index);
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
  model?: import("./tool-surface-plan.js").AgentToolSurfacePlanParams["model"];
  /** Keep the selected host configuration for Tool Search catalog hooks and gateway tool policy. */
  toolSearchRuntimeConfig: OpenClawConfig | undefined;
  codeModeControlsEnabled: boolean;
  toolSearchConfig: ToolSearchConfig;
};

export function applyAgentToolSurfaceCatalog({
  codeModeControlsEnabled,
  toolSearchConfig,
  toolSearchRuntimeConfig,
  model,
  ...catalogParams
}: ApplyAgentToolSurfaceCatalogParams) {
  // Reply delivery changes per turn; keep an authorized message tool visible
  // throughout the conversation instead of changing the provider's tool prefix.
  const applyCatalog = codeModeControlsEnabled
    ? applyCodeModeCatalog
    : toolSearchConfig.mode === "directory"
      ? applyToolSchemaDirectoryCatalog
      : applyToolSearchCatalog;
  const directToolNames = ["message", "progress_card"];
  if (
    !codeModeControlsEnabled &&
    catalogParams.config?.tools?.toolSearch === undefined &&
    model?.api === "ollama" &&
    model.toolSearchMode === "tools"
  ) {
    directToolNames.push("web_search", "web_fetch", "memory_search", "memory_get");
  }
  // Operator include/exclude selectors already decide placement; Code Mode ignores them.
  if (
    codeModeControlsEnabled ||
    (toolSearchConfig.enabled && !toolSearchConfig.include && !toolSearchConfig.exclude)
  ) {
    directToolNames.push(...selectAlwaysLoadedPluginToolNames(catalogParams.tools));
  }
  return applyCatalog({
    ...catalogParams,
    config: codeModeControlsEnabled ? catalogParams.config : toolSearchRuntimeConfig,
    toolSearchConfig,
    directToolNames,
  });
}
