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
import type { CatalogTool } from "./tool-search-types.js";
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
  publishedNames?: ReadonlyMap<string, readonly string[]>,
  project?: (selected: readonly string[]) => ReadonlyMap<string, readonly string[]>,
): string[] {
  let variableNames = false;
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
    const namesForTool = publishedNames?.get(name) ?? [name];
    variableNames ||= namesForTool.some((alias) => alias !== name);
    const bytes = namesForTool.reduce(
      (total, published) =>
        total + Buffer.byteLength(JSON.stringify({ name: published, description, parameters })),
      0,
    );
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
  let adjustment = 0;
  const charge = (request: { name: string; bytes: number }, available: number) => {
    let next = 0;
    if (project && publishedNames && variableNames) {
      const aliases = publishedNames.get(request.name);
      const onlyName = aliases?.length === 1 ? aliases[0] : undefined;
      const minimum =
        onlyName && onlyName !== request.name
          ? request.bytes - Buffer.byteLength(onlyName)
          : request.bytes;
      if (minimum > available) {
        return undefined;
      }
      const names = [...loaded, request.name];
      const projected = project(names);
      for (const name of [...(alreadyDirect ?? []), ...names]) {
        const initial = publishedNames.get(name);
        for (const [i, alias] of (projected.get(name) ?? []).entries()) {
          const original = initial?.[i] ?? name;
          next += Buffer.byteLength(alias) - Buffer.byteLength(original);
        }
      }
    }
    const bytes = request.bytes + next - adjustment;
    if (bytes > available) {
      return undefined;
    }
    adjustment = next;
    loaded.push(request.name);
    return bytes;
  };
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
      const bytes = charge(request, share);
      if (bytes !== undefined) {
        share -= bytes;
        remaining -= bytes;
      } else {
        skipped.push(request);
      }
    }
  }
  const deferred: string[] = [];
  for (const request of skipped) {
    const bytes = charge(request, remaining);
    if (bytes !== undefined) {
      remaining -= bytes;
    } else {
      deferred.push(request.name);
    }
  }
  const warning = deferred.join(", ");
  if (warning && warning !== lastOverBudgetWarning) {
    lastOverBudgetWarning = warning;
    log.warn(
      `Plugin tools outside this always-loaded budget allocation (saved listings may differ): ${warning}`,
    );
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
  return applyCatalog({
    ...catalogParams,
    ...(!codeModeControlsEnabled &&
      !toolSearchConfig.include &&
      toolSearchConfig.exclude && { selectPluginTools: selectAlwaysLoadedPluginToolNames }),
    config: codeModeControlsEnabled ? catalogParams.config : toolSearchRuntimeConfig,
    toolSearchConfig,
    directToolNames,
  });
}
