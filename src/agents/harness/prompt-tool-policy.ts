import { createHash } from "node:crypto";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { rememberBoundedKey } from "../../infra/dedupe.js";
import { logWarn } from "../../logger.js";
import type { PluginHookToolRoute } from "../../plugins/hook-agent-context.types.js";
import {
  buildPluginToolMetadataKey,
  classifyAgentToolSource,
  getPluginToolMeta,
} from "../../plugins/tool-metadata.js";
import {
  finalizeAgentToolAvailability,
  isAgentToolExecutionAvailable,
} from "../agent-tool-availability.js";
import { isGatewayToolPolicyControl } from "../agent-tool-metadata.js";
import {
  CODE_MODE_EXEC_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
  isCodeModeControlTool,
} from "../code-mode-control-tools.js";
import { getPreparedCodeModeCatalogBindings } from "../code-mode-prepared-catalog.js";
import { buildCodeModeCatalogPrompt } from "../code-mode.js";
import {
  applyEmbeddedAttemptToolsAllow,
  applyEmbeddedToolEntryCap,
  mergeForcedEmbeddedAttemptToolsAllow,
} from "../embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { normalizeToolPolicyName } from "../tool-policy.js";
import { resolveToolSearchConfig } from "../tool-search-config.js";
import {
  TOOL_CALL_RAW_TOOL_NAME,
  TOOL_SEARCH_CONTROL_TOOL_NAMES,
  type NativePromptRoutes,
  type ToolSearchConfig,
} from "../tool-search-protocol.js";
import {
  buildToolSchemaDirectoryPrompt,
  restrictToolSearchCatalog,
  type ToolSearchCatalogEntry,
  type ToolSearchCatalogRef,
} from "../tool-search.js";
import type { ToolUsageRankingSnapshot } from "../tool-usage-ranking.js";
import type { AnyAgentTool } from "../tools/common.js";

type NamedTool = { name: string };
type CatalogDiagnosticIdentity = { agentId?: string; sessionKey?: string; sessionId?: string };
const largeCatalogWarnings = new Set<string>();

function warnLargeCatalog(
  tools: readonly NamedTool[],
  identity?: CatalogDiagnosticIdentity,
  entries: readonly ToolSearchCatalogEntry[] = [],
) {
  if (tools.length + entries.length <= 64 || (!identity?.sessionKey && !identity?.sessionId)) {
    return;
  }
  const callableEntries = entries.filter((entry) => isAgentToolExecutionAvailable(entry.tool));
  const directCatalogNames = new Set(
    callableEntries.filter((entry) => entry.directVisible).map((entry) => entry.name),
  );
  const toolIds = [
    ...new Set([
      ...callableEntries.map((entry) => entry.id),
      ...tools
        .filter((tool) => isAgentToolExecutionAvailable(tool) && !directCatalogNames.has(tool.name))
        .map((tool) => `direct:${tool.name}`),
    ]),
  ].toSorted();
  if (toolIds.length <= 64) {
    return;
  }
  const key = createHash("sha256")
    .update(JSON.stringify([identity.agentId, identity.sessionKey, identity.sessionId, toolIds]))
    .digest("hex");
  if (rememberBoundedKey(largeCatalogWarnings, key, 256)) {
    logWarn(
      `tools: effective session tool catalog contains ${toolIds.length} tools ` +
        `(agent=${identity.agentId ?? "unknown"}); exceeds the advisory 64-tool threshold. ` +
        "This is not the provider-advertised tool count: Code Mode and deferred discovery may expose fewer definitions. No tools were removed.",
    );
  }
}

function isAgentTool<T extends NamedTool>(tool: T): tool is T & AnyAgentTool {
  return "execute" in tool && typeof tool.execute === "function";
}

function uniqueToolsByName<T extends NamedTool>(tools: readonly T[]): Map<string, T | undefined> {
  const unique = new Map<string, T | undefined>();
  for (const tool of tools) {
    const name = normalizeToolPolicyName(tool.name);
    unique.set(name, unique.has(name) ? undefined : tool);
  }
  return unique;
}

export function collectPluginToolRoutes(
  directTools: readonly NamedTool[],
  entries: readonly ToolSearchCatalogEntry[] = [],
): ReadonlyMap<string, PluginHookToolRoute> {
  const routes = new Map<string, PluginHookToolRoute>();
  const direct = uniqueToolsByName(directTools);
  const dispatcher = direct.get(TOOL_CALL_RAW_TOOL_NAME);
  const executor = direct.get(CODE_MODE_EXEC_TOOL_NAME);
  const dispatch =
    dispatcher &&
    isGatewayToolPolicyControl(dispatcher) &&
    isAgentToolExecutionAvailable(dispatcher);
  const code =
    executor && isCodeModeControlTool(executor) && isAgentToolExecutionAvailable(executor);
  const codeBindings =
    code && !dispatch
      ? new Map(
          getPreparedCodeModeCatalogBindings(entries).map(({ id, callableName }) => [
            id,
            callableName,
          ]),
        )
      : undefined;

  const add = (tool: NamedTool, route: PluginHookToolRoute, catalogId?: string) => {
    const meta = getPluginToolMeta(tool);
    if (!meta || meta.mcp || meta.ownerUnverified || !isAgentToolExecutionAvailable(tool)) {
      return;
    }
    if (catalogId !== undefined && catalogId !== `openclaw:${meta.pluginId}:${tool.name}`) {
      return;
    }
    routes.set(
      buildPluginToolMetadataKey(meta.pluginId, normalizeToolPolicyName(tool.name)),
      route,
    );
  };
  for (const entry of entries) {
    if (entry.source !== "openclaw" || entry.onDemand) {
      continue;
    }
    if (dispatch) {
      add(entry.tool, "dispatch", entry.id);
    } else {
      const callableName = codeBindings?.get(entry.id);
      if (callableName) {
        add(entry.tool, { callableName }, entry.id);
      }
    }
  }
  for (const tool of direct.values()) {
    if (tool) {
      add(tool, "direct");
    }
  }
  return routes;
}

function filterTools<T extends NamedTool>(
  tools: readonly T[],
  toolsAllow?: string[],
  toolMeta: (tool: T) => { pluginId: string } | undefined = (tool) =>
    isAgentTool(tool) ? getPluginToolMeta(tool) : undefined,
): T[] {
  return toolsAllow === undefined
    ? [...tools]
    : applyEmbeddedAttemptToolsAllow([...tools], toolsAllow, { toolMeta });
}

function exactIdOnlyPromptNames(entries: readonly ToolSearchCatalogEntry[]): Set<string> {
  const seen = new Set<string>();
  const exact = new Set<string>();
  for (const entry of entries) {
    if (entry.requiresExactId || seen.has(entry.name)) {
      exact.add(entry.name);
    }
    seen.add(entry.name);
  }
  return exact;
}

function canInvokePromptCatalog(
  callableTools: readonly NamedTool[],
  codeMode: boolean,
  directDirectory: boolean,
): boolean {
  if (!codeMode && directDirectory) {
    return true;
  }
  const route = codeMode ? CODE_MODE_EXEC_TOOL_NAME : TOOL_CALL_RAW_TOOL_NAME;
  return callableTools.some((tool) => normalizeToolPolicyName(tool.name) === route);
}

export function selectNativePromptRoutes(
  tools: readonly NamedTool[],
  catalogEntries: readonly ToolSearchCatalogEntry[] | undefined,
  params: {
    capabilityToolNames: Iterable<string>;
    codeModeActive?: boolean;
    toolSearchDirectoryEnabled: boolean;
    deferredToolsDirectlyCallable?: boolean;
  },
): NativePromptRoutes {
  const directNative = new Set(
    tools
      .filter((tool) => classifyAgentToolSource(tool).source === "openclaw")
      .map((tool) => tool.name),
  );
  const catalogReachable =
    (!params.codeModeActive && !params.toolSearchDirectoryEnabled) ||
    canInvokePromptCatalog(
      tools,
      params.codeModeActive === true,
      params.deferredToolsDirectlyCallable === true,
    );
  const capabilities = new Set(params.capabilityToolNames);
  if (!catalogReachable) {
    for (const name of capabilities) {
      if (!directNative.has(name)) {
        capabilities.delete(name);
      }
    }
  }
  const exactDispatchIds = new Map<string, string>();
  if (!params.codeModeActive && catalogEntries && catalogReachable) {
    for (const name of exactIdOnlyPromptNames(catalogEntries)) {
      if (!capabilities.has(name) || directNative.has(name)) {
        continue;
      }
      if (directNative.has(TOOL_CALL_RAW_TOOL_NAME)) {
        const native = catalogEntries.filter(
          (entry) =>
            entry.name === name &&
            entry.source === "openclaw" &&
            isAgentToolExecutionAvailable(entry.tool),
        );
        if (native.length === 1 && native[0]) {
          exactDispatchIds.set(name, native[0].id);
          continue;
        }
      }
      capabilities.delete(name);
    }
  }
  if (
    params.codeModeActive &&
    catalogEntries &&
    !catalogEntries?.some(
      (entry) =>
        entry.source === "openclaw" &&
        entry.name === "exec" &&
        isAgentToolExecutionAvailable(entry.tool),
    )
  ) {
    capabilities.delete("exec");
  }
  return { capabilities: [...capabilities].toSorted(), catalogReachable, exactDispatchIds };
}

export function createAgentHarnessPromptToolPolicy<T extends NamedTool>(params: {
  diagnosticIdentity?: CatalogDiagnosticIdentity;
  tools: readonly T[];
  catalogRef?: ToolSearchCatalogRef;
  catalogEntries?: readonly ToolSearchCatalogEntry[];
  codeModeControlsEnabled: boolean;
  deferredToolsDirectlyCallable?: boolean;
  catalogPrompt?: {
    config?: OpenClawConfig;
    agentId?: string;
    sessionKey?: string;
    contextTokenBudget?: number;
    usageRanking?: ToolUsageRankingSnapshot;
    toolSearchConfig?: ToolSearchConfig;
    canRecommendTool?: (name: string) => boolean;
  };
}) {
  const baselineTools = [...params.tools];
  const currentCatalog = params.catalogRef?.current;
  const catalog =
    currentCatalog && params.catalogRef
      ? {
          ref: params.catalogRef,
          entries: [...(params.catalogEntries ?? currentCatalog.entries)],
          directOnlyToolNames: params.catalogRef.baselineDirectOnlyToolNames,
          controlNames: params.codeModeControlsEnabled
            ? new Set([CODE_MODE_EXEC_TOOL_NAME, CODE_MODE_WAIT_TOOL_NAME])
            : TOOL_SEARCH_CONTROL_TOOL_NAMES,
        }
      : undefined;
  return {
    apply: (input: { toolsAllow?: string[]; forceToolNames?: readonly string[] } = {}) => {
      const toolsAllow = mergeForcedEmbeddedAttemptToolsAllow(input.toolsAllow, {
        forceToolNames: input.forceToolNames,
      });
      const allowedTools = filterTools(baselineTools, toolsAllow);
      if (!catalog) {
        finalizeAgentToolAvailability(allowedTools.filter(isAgentTool));
        warnLargeCatalog(allowedTools, params.diagnosticIdentity);
        return {
          tools: allowedTools,
          toolSchemaDirectoryPrompt: undefined,
          callableToolNames: normalizeUniqueStringEntries(
            allowedTools.filter(isAgentToolExecutionAvailable).map((tool) => tool.name),
          ),
        };
      }
      const allowedEntries = applyEmbeddedToolEntryCap(
        catalog.entries,
        toolsAllow,
        (entry) => entry.tool,
        (entry, tool) => ({ ...entry, tool }),
        { toolMeta: getPluginToolMeta },
      );
      const catalogCount = restrictToolSearchCatalog({
        catalogRef: catalog.ref,
        allowedToolNames: new Set(allowedEntries.map((entry) => entry.name)),
        allowedDirectToolNames: new Set(allowedTools.map((tool) => tool.name)),
        baselineEntries: allowedEntries,
      });
      const tools =
        catalogCount && toolsAllow
          ? filterTools(
              baselineTools,
              mergeForcedEmbeddedAttemptToolsAllow(toolsAllow, {
                forceToolNames: [...catalog.controlNames],
              }),
            )
          : allowedTools;
      catalog.ref.directOnlyToolNames = new Set(
        tools
          .filter((tool) => catalog.directOnlyToolNames?.has(tool.name))
          .map((tool) => tool.name),
      );
      const callableTools = tools.filter(isAgentToolExecutionAvailable);
      const controlNames = new Set(
        callableTools
          .map((tool) => normalizeToolPolicyName(tool.name))
          .filter((name) => catalog.controlNames.has(name)),
      );
      const directDirectory =
        params.deferredToolsDirectlyCallable ??
        (params.catalogPrompt !== undefined &&
          (
            params.catalogPrompt.toolSearchConfig ??
            resolveToolSearchConfig(params.catalogPrompt.config)
          ).mode === "directory");
      const catalogReachable =
        catalogCount > 0 &&
        canInvokePromptCatalog(callableTools, params.codeModeControlsEnabled, directDirectory);
      const unreachableNames =
        directDirectory && !controlNames.has(TOOL_CALL_RAW_TOOL_NAME)
          ? exactIdOnlyPromptNames(catalog.ref.current?.entries ?? [])
          : undefined;
      warnLargeCatalog(
        catalogReachable
          ? tools.filter((tool) => !catalog.controlNames.has(normalizeToolPolicyName(tool.name)))
          : tools,
        params.diagnosticIdentity,
        catalogReachable ? allowedEntries : [],
      );
      return {
        tools,
        toolSchemaDirectoryPrompt:
          catalogReachable && params.catalogPrompt
            ? params.codeModeControlsEnabled
              ? buildCodeModeCatalogPrompt(
                  { ...params.catalogPrompt, catalogRef: catalog.ref },
                  catalog.ref.current?.entries ?? [],
                  params.catalogPrompt.usageRanking,
                )
              : buildToolSchemaDirectoryPrompt(
                  { ...params.catalogPrompt, catalogRef: catalog.ref },
                  {
                    controlNames,
                    canRecommendTool: params.catalogPrompt.canRecommendTool,
                    contextTokenBudget: params.catalogPrompt.contextTokenBudget,
                    usageRanking: params.catalogPrompt.usageRanking,
                  },
                )
            : undefined,
        callableToolNames: normalizeUniqueStringEntries([
          ...callableTools.map((tool) => tool.name),
          ...(catalogReachable
            ? allowedEntries
                .filter(
                  (entry) =>
                    !unreachableNames?.has(entry.name) && isAgentToolExecutionAvailable(entry.tool),
                )
                .map((entry) => entry.name)
            : []),
        ]),
      };
    },
  };
}
