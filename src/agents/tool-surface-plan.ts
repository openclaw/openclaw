import { selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import type { ToolGrant } from "../shared/tool-grant.js";
import { isAgentToolExecutionAvailable } from "./agent-tool-availability.js";
import { applyCodeModeCatalog } from "./code-mode.js";
import { isLocalModelLeanEnabled } from "./local-model-lean.js";
import type { EmbeddedRunTrigger } from "./run-trigger.js";
import type { AgentRuntimePlan } from "./runtime-plan/types.js";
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
  memoryFlushDispatcher?: "tool-search" | "code-mode";
  toolsEnabled: boolean;
  disableTools?: boolean;
  isRawModelRun: boolean;
  toolsAllow?: ToolGrant<readonly string[]>;
  trigger?: EmbeddedRunTrigger;
};

export function selectAgentToolSurfaceRuntimeConfig(
  params: AgentToolSurfacePlanParams,
  privateMessageOnly: boolean,
) {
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
  model?: AgentToolSurfacePlanParams["model"];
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
  const applyCatalog = codeModeControlsEnabled
    ? applyCodeModeCatalog
    : toolSearchConfig.mode === "directory"
      ? applyToolSchemaDirectoryCatalog
      : applyToolSearchCatalog;
  const directToolNames = codeModeControlsEnabled
    ? ["message", "ask_user"]
    : ["message", "ask_user", "progress_card"];
  if (!codeModeControlsEnabled && catalogParams.config?.tools?.toolSearch === undefined) {
    if (
      catalogParams.tools.some(
        (tool) => tool.name === "web_search" && isAgentToolExecutionAvailable(tool),
      )
    ) {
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
    directToolNames.push(...selectAlwaysLoadedPluginToolNames(catalogParams.tools));
  }
  return applyCatalog({
    ...catalogParams,
    config: codeModeControlsEnabled ? catalogParams.config : toolSearchRuntimeConfig,
    toolSearchConfig,
    directToolNames,
  });
}
