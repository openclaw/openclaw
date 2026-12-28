import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { isAgentToolExecutionAvailable } from "./agent-tool-availability.js";
import { applyCodeModeCatalog } from "./code-mode.js";
import { isLocalModelLeanEnabled } from "./local-model-lean.js";
import { BASE_COMPACT_TOOL_SEARCH_DEFAULTS } from "./model-profiles/base.generated.js";
import type { EmbeddedRunTrigger } from "./run-trigger.js";
import type { AgentRuntimePlan } from "./runtime-plan/types.js";
import { TOOL_CALL_RAW_TOOL_NAME, type ToolSearchConfig } from "./tool-search-protocol.js";
import type { CatalogTool, ToolSearchCatalogCompactionParams } from "./tool-search-types.js";
import { applyToolSchemaDirectoryCatalog, applyToolSearchCatalog } from "./tool-search.js";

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
  toolsAllow?: readonly string[];
  trigger?: EmbeddedRunTrigger;
};

export function selectAgentToolSurfaceRuntimeConfig(
  params: AgentToolSurfacePlanParams,
  privateMessageOnly: boolean,
  runtimeConfig: OpenClawConfig | undefined,
  compactCatalog: boolean,
): OpenClawConfig | undefined {
  if (
    privateMessageOnly ||
    runtimeConfig?.tools?.toolSearch !== undefined ||
    (!compactCatalog &&
      params.model?.toolSearchMode !== "tools" &&
      !isLocalModelLeanEnabled({ ...params, config: runtimeConfig }))
  ) {
    return runtimeConfig;
  }
  return {
    ...runtimeConfig,
    tools: {
      ...runtimeConfig?.tools,
      toolSearch: {
        ...BASE_COMPACT_TOOL_SEARCH_DEFAULTS,
        // Select every eligible tool for deferral. This travels with the worker presentation,
        // skips optional direct schemas and never grants a tool filtered out by policy.
        ...(compactCatalog ? { include: [{ name: "*" }] } : {}),
      },
    },
  };
}

const PLUGIN_ALWAYS_LOADED_TOOL_BYTES = 13_000;
const log = createSubsystemLogger("agents/tool-surface");
let lastOverBudgetWarning: string | undefined;

export function selectAlwaysLoadedPluginToolNames(
  tools: readonly CatalogTool[],
  alreadyDirect?: ReadonlySet<string>,
): string[] {
  const requests = new Map<
    string,
    { queue: { name: string; bytes: number; rank: number }[]; used: number; bytes: number }
  >();
  for (const tool of tools) {
    const meta = getPluginToolMeta(tool);
    if (meta?.alwaysLoadedRank === undefined || (meta.mcp && !alreadyDirect)) {
      continue;
    }
    const { name, description, parameters } = tool;
    const bytes = Buffer.byteLength(JSON.stringify({ name, description, parameters }));
    const pluginId = meta.alwaysLoadedPluginId ?? meta.pluginId;
    let owner = requests.get(pluginId);
    if (!owner) {
      owner = { queue: [], used: 0, bytes: 0 };
      requests.set(pluginId, owner);
    }
    owner.bytes += bytes;
    if (alreadyDirect?.has(name)) {
      owner.used += bytes;
    } else {
      owner.queue.push({ name, bytes, rank: meta.alwaysLoadedRank });
    }
  }
  const loaded: string[] = [];
  const skipped: { name: string; bytes: number }[] = [];
  let remaining = PLUGIN_ALWAYS_LOADED_TOOL_BYTES;
  const reserved = new Set(
    [...requests.values()].filter((owner) => owner.used > 0).toSorted((a, b) => b.used - a.used),
  );
  const queues = [...requests].toSorted(
    ([a, left], [b, right]) => left.bytes - right.bytes || (a < b ? -1 : 1),
  );
  for (const [index, [, owner]] of queues.entries()) {
    let available = remaining;
    let count = queues.length - index;
    for (const pending of reserved) {
      if (pending.used <= available / count) {
        break;
      }
      available -= pending.used;
      count--;
    }
    let share = count ? available / count - owner.used : 0;
    reserved.delete(owner);
    remaining -= owner.used;
    for (const request of owner.queue.toSorted((a, b) => a.rank - b.rank)) {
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
const routineKnowledgeTools = new Set([
  "knowledge_grep",
  "knowledge_lookup",
  "knowledge_record",
  "knowledge_remember",
  "knowledge_status",
]);

export function isRoutineKnowledgeTool(tool: Pick<CatalogTool, "name">): boolean {
  const meta = getPluginToolMeta(tool);
  return (
    meta?.pluginId === "knowledge" &&
    !meta.mcp &&
    meta.alwaysLoadedRank !== undefined &&
    routineKnowledgeTools.has(tool.name)
  );
}

const selectRoutinePluginTools: NonNullable<
  ToolSearchCatalogCompactionParams["selectDirectTools"]
> = (tools, isDirect) => {
  const direct = new Set<string>();
  const candidates = tools.filter((tool) => {
    const meta = getPluginToolMeta(tool);
    if (meta?.alwaysLoadedRank === undefined) {
      return false;
    }
    if (isDirect(tool)) {
      direct.add(tool.name);
      return true;
    }
    return isRoutineKnowledgeTool(tool);
  });
  return selectAlwaysLoadedPluginToolNames(candidates, direct);
};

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
  // Policy can admit search without dispatch. Don't hide direct tools behind
  // a compact profile when the model would have no way to invoke them.
  const deferOptional =
    toolSearchConfig.include &&
    (toolSearchConfig.mode === "directory" ||
      catalogParams.tools.some(
        (tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME && isAgentToolExecutionAvailable(tool),
      ));
  const keepLocalDefaults = toolSearchConfig.include
    ? !deferOptional
    : catalogParams.config?.tools?.toolSearch === undefined;
  if (!codeModeControlsEnabled && keepLocalDefaults) {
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
    !catalogParams.catalogRef?.sessionPinnedToolNames &&
    (codeModeControlsEnabled ||
      (toolSearchConfig.enabled && !deferOptional && !toolSearchConfig.exclude))
  ) {
    directToolNames.push(...selectAlwaysLoadedPluginToolNames(catalogParams.tools));
  }
  const selectDirectTools =
    !codeModeControlsEnabled && !toolSearchConfig.include && toolSearchConfig.exclude
      ? selectRoutinePluginTools
      : undefined;
  return applyCatalog({
    ...catalogParams,
    selectDirectTools,
    config: codeModeControlsEnabled ? catalogParams.config : toolSearchRuntimeConfig,
    toolSearchConfig,
    directToolNames,
  });
}
