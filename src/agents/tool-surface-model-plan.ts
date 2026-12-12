import type { AgentToolSurfacePresentation } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { isExactToolGrant, toolGrantNames } from "../shared/tool-grant.js";
import { getActiveAgentRingZeroTools } from "./agent-tools.ring-zero-context.js";
import { isCodeModeEngagedForModel, resolveCodeModeConfig } from "./code-mode.js";
import { toolSearchDefaultsSchema } from "./model-profile.js";
import { BASE_TOOL_SEARCH_PROFILE, resolveBuiltInModelProfile } from "./model-profiles/built-in.js";
import { normalizeToolPolicyName, readToolAllowlistIntersection } from "./tool-policy-shared.js";
import {
  copyToolSearchConfig,
  resolveToolSearchConfig,
  type ToolSearchLimitAdjustment,
} from "./tool-search-config.js";
import {
  selectAgentToolSurfaceRuntimeConfig,
  type AgentToolSurfacePlanParams,
} from "./tool-surface-plan.js";

const profileToolSearchDefaultsSchema = toolSearchDefaultsSchema.partial();

export function resolveAgentToolSurfacePlan(params: AgentToolSurfacePlanParams) {
  const restrictions = params.toolsAllow
    ? (readToolAllowlistIntersection(params.toolsAllow) ?? [toolGrantNames(params.toolsAllow)])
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
  const { runtimeConfig, selectedToolConfig } = selectAgentToolSurfaceRuntimeConfig(
    params,
    completionPrivateMessageOnly,
  );
  // Apply restrictions after snapshot selection so config rebinding cannot
  // restore discovery for direct-tool or persistence-only turns.
  const isMemoryFlushRun = params.trigger === "memory";
  const disablesToolSearch =
    params.disableToolSearch ||
    (isMemoryFlushRun && params.memoryFlushDispatcher !== "tool-search");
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
    !completionPrivateMessageOnly &&
    !isExactToolGrant(params.toolsAllow);
  const codeModeControlsEnabled =
    toolsAvailable &&
    (!isMemoryFlushRun || params.memoryFlushDispatcher === "code-mode") &&
    isCodeModeEngagedForModel(codeModeConfig, params.model);
  const toolSearchControlsEnabled =
    toolsAvailable && !codeModeControlsEnabled && toolSearchConfig.enabled;
  return {
    codeModeConfig,
    codeModeControlsEnabled,
    toolSearchControlsEnabled,
    toolSearchConfig,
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
