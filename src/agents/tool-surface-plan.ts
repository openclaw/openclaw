import type { AgentToolSurfacePresentation } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getActiveAgentRingZeroTools } from "./agent-tools.ring-zero-context.js";
import {
  applyCodeModeCatalog,
  isCodeModeEngagedForModel,
  resolveCodeModeConfig,
} from "./code-mode.js";
import { isLocalModelLeanEnabled } from "./local-model-lean.js";
import { toolSearchDefaultsSchema } from "./model-profile.js";
import { BASE_TOOL_SEARCH_PROFILE, resolveBuiltInModelProfile } from "./model-profiles/built-in.js";
import type { EmbeddedRunTrigger } from "./run-trigger.js";
import type { AgentRuntimePlan } from "./runtime-plan/types.js";
import { normalizeToolPolicyName, readToolAllowlistIntersection } from "./tool-policy-shared.js";
import {
  copyToolSearchConfig,
  resolveToolSearchConfig,
  type ToolSearchLimitAdjustment,
} from "./tool-search-config.js";
import type { ToolSearchConfig } from "./tool-search-protocol.js";
import { applyToolSchemaDirectoryCatalog, applyToolSearchCatalog } from "./tool-search.js";

const profileToolSearchDefaultsSchema = toolSearchDefaultsSchema.partial();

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
  /** An embedded session with pinned definitions resolves declared personal servers only in direct mode. */
  listPinnedRequesterMcpServers?: () => readonly string[];
  /** Restore only the restricted catalog of a memory flush on its source's Tool Search pin. */
  memoryFlushToolSearch?: boolean;
  toolsEnabled: boolean;
  disableTools?: boolean;
  isRawModelRun: boolean;
  toolsAllow?: readonly string[];
  trigger?: EmbeddedRunTrigger;
};

export function resolveAgentToolSurfacePlan(params: AgentToolSurfacePlanParams) {
  const restrictions = params.toolsAllow
    ? (readToolAllowlistIntersection(params.toolsAllow) ?? [params.toolsAllow])
    : [];
  // Private completion replies have one message capability. Ordinary forced
  // delivery keeps message direct while other tools can still use discovery.
  const completionPrivateMessageOnly =
    params.forceDirectMessageTool &&
    restrictions.some(
      (allow) => allow.length === 1 && normalizeToolPolicyName(allow[0] ?? "") === "message",
    );
  const codeModeConfig = resolveCodeModeConfig(
    params.config,
    params.agentId,
    params.modelProvider && params.modelId
      ? { provider: params.modelProvider, modelId: params.modelId }
      : undefined,
  );
  codeModeConfig.enabled = params.codeModeOverride ?? codeModeConfig.enabled;
  // Select before overlay cloning; cloning source config first loses snapshot identity and can
  // reintroduce unresolved SecretRefs into plugin tool factories.
  const runtimeConfig = selectLiveRuntimeConfig(params.config);
  const selectedToolConfig: OpenClawConfig | undefined =
    completionPrivateMessageOnly ||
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
  // Apply restrictions after snapshot selection so config rebinding cannot
  // restore discovery for direct-tool or persistence-only turns.
  const isMemoryFlushRun = params.trigger === "memory";
  const disablesToolSearch =
    params.disableToolSearch || (isMemoryFlushRun && !params.memoryFlushToolSearch);
  const toolSearchRuntimeConfig = disablesToolSearch
    ? {
        ...selectedToolConfig,
        tools: { ...selectedToolConfig?.tools, toolSearch: false as const },
      }
    : selectedToolConfig;
  // A supplied plan owns selection, including an intentionally unresolved native profile.
  const modelProfile = params.runtimePlan
    ? params.runtimePlan.modelProfile
    : resolveBuiltInModelProfile({
        providerId: params.modelProvider,
        canonicalModelId: params.modelId,
        wireModelId: params.model?.id,
        runtime: "embedded",
        task: "chat",
      });
  const toolSearch = modelProfile?.toolSearch ?? BASE_TOOL_SEARCH_PROFILE;
  // SDK callers can supply structural profiles; validate and detach their defaults at intake.
  const toolSearchDefaults =
    params.runtimePlan && modelProfile?.toolSearch
      ? Object.freeze(profileToolSearchDefaultsSchema.parse(toolSearch.defaults))
      : toolSearch.defaults;
  const toolSearchLimitAdjustments: ToolSearchLimitAdjustment[] = [];
  const toolSearchConfig = resolveToolSearchConfig(
    toolSearchRuntimeConfig,
    toolSearchDefaults,
    (adjustment) => toolSearchLimitAdjustments.push(adjustment),
  );
  const setting = toolSearchRuntimeConfig?.tools?.toolSearch;
  const authored = typeof setting === "object" ? setting : undefined;
  const settingOrigin = {
    kind: disablesToolSearch
      ? "runtime-override"
      : selectedToolConfig !== runtimeConfig
        ? "model-default"
        : "configuration",
  } as const;
  const toolSearchOrigins = {
    enabled: setting === undefined ? toolSearch.origins.enabled : settingOrigin,
    mode: authored?.mode === undefined ? toolSearch.origins.mode : settingOrigin,
    searchDefaultLimit:
      authored?.searchDefaultLimit === undefined
        ? toolSearch.origins.searchDefaultLimit
        : settingOrigin,
    maxSearchLimit:
      authored?.maxSearchLimit === undefined ? toolSearch.origins.maxSearchLimit : settingOrigin,
  };
  const toolsAvailable =
    params.toolsEnabled &&
    getActiveAgentRingZeroTools().length === 0 &&
    params.disableTools !== true &&
    !params.isRawModelRun &&
    restrictions.every((allow) => allow.length > 0) &&
    !completionPrivateMessageOnly;
  const codeModeControlsEnabled =
    toolsAvailable && !isMemoryFlushRun && isCodeModeEngagedForModel(codeModeConfig, params.model);
  // A personal server can require consent even to list its tools. Keep discovery for
  // those servers alone when the rest of a pinned session uses direct definitions.
  const requesterMcpServers =
    toolsAvailable &&
    !isMemoryFlushRun &&
    !disablesToolSearch &&
    !codeModeControlsEnabled &&
    !toolSearchConfig.enabled
      ? params.listPinnedRequesterMcpServers?.()
      : undefined;
  const requesterMcpCatalog = requesterMcpServers?.length
    ? new Set(requesterMcpServers)
    : undefined;
  const toolSearchControlsEnabled =
    toolsAvailable &&
    !codeModeControlsEnabled &&
    (toolSearchConfig.enabled || requesterMcpCatalog !== undefined);
  return {
    codeModeConfig,
    codeModeControlsEnabled,
    toolSearchControlsEnabled,
    requesterMcpCatalog,
    toolSearchConfig: requesterMcpCatalog
      ? {
          ...toolSearchConfig,
          enabled: true,
          mode: "tools" as const,
          include: [{ source: "mcp" as const }],
          exclude: undefined,
        }
      : toolSearchConfig,
    toolSearchProfileDefaults: toolSearchDefaults,
    toolSearchRuntimeConfig,
    toolSearchOrigins,
    toolSearchLimitAdjustments,
  };
}

/** Only resolved presentation facts cross a placement boundary; runtime config stays on its owner. */
export function prepareAgentToolSurfacePresentation(
  params: AgentToolSurfacePlanParams,
): AgentToolSurfacePresentation {
  const plan = resolveAgentToolSurfacePlan(params);
  return {
    codeMode: { ...plan.codeModeConfig, enabled: plan.codeModeControlsEnabled },
    toolSearch: {
      ...copyToolSearchConfig(plan.toolSearchConfig),
      enabled: plan.toolSearchControlsEnabled,
    },
    forceDirectMessageTool: params.forceDirectMessageTool,
  };
}

type CodeModeCatalogParams = Parameters<typeof applyCodeModeCatalog>[0];
type ApplyAgentToolSurfaceCatalogParams = Omit<CodeModeCatalogParams, "directToolNames"> & {
  model?: AgentToolSurfacePlanParams["model"];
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
  return applyCatalog({
    ...catalogParams,
    config: codeModeControlsEnabled ? catalogParams.config : toolSearchRuntimeConfig,
    toolSearchConfig,
    directToolNames,
  });
}
