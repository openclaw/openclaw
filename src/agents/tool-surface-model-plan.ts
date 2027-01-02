import type { AgentProfileV2Origin } from "agentprofiles";
import type { AgentToolSurfacePresentation } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import { hasGlobalHooks } from "../plugins/hook-runner-global.js";
import {
  resolveAgentConfig,
  resolveSelectedSessionAgentId,
  tryResolveLegacyDataOwnerAgentId,
  tryResolveSoleAgentId,
} from "./agent-scope-config.js";
import { getActiveAgentRingZeroTools } from "./agent-tools.ring-zero-context.js";
import type { CodeModeConfig } from "./code-mode-config.types.js";
import {
  type CodeModeConfigScope,
  type CodeModeLimitAdjustment,
  isCodeModeEngagedForModel,
  resolveCodeModeConfig,
} from "./code-mode-runtime.js";
import { resolveModelProfileSelection } from "./model-profile-selection.js";
import { profileCodeModeDefaultsSchema, profileToolSearchDefaultsSchema } from "./model-profile.js";
import {
  BASE_CODE_MODE_PROFILE,
  BASE_TOOL_SEARCH_PROFILE,
  resolveBuiltInModelProfile,
} from "./model-profiles/built-in.js";
import { resolveToolFsConfig } from "./tool-fs-policy.js";
import { normalizeToolPolicyName, readToolAllowlistIntersection } from "./tool-policy-shared.js";
import {
  copyToolSearchConfig,
  resolveToolSearchConfig,
  type ToolSearchLimitAdjustment,
  resolveAgentToolSearchOverride,
} from "./tool-search-config.js";
import {
  selectAgentToolSurfaceRuntimeConfig,
  type AgentToolSurfacePlanParams,
} from "./tool-surface-plan.js";

type CodeModeOrigin =
  | AgentProfileV2Origin
  | { kind: "configuration"; scope: CodeModeConfigScope }
  | { kind: "runtime-override" };

export function resolveAgentToolSurfacePlan(params: AgentToolSurfacePlanParams) {
  const restrictions = params.toolsAllow
    ? (readToolAllowlistIntersection(params.toolsAllow) ?? [params.toolsAllow])
    : [];
  const completionPrivateMessageOnly =
    params.forceDirectMessageTool &&
    restrictions.some(
      (allow) => allow.length === 1 && normalizeToolPolicyName(allow[0] ?? "") === "message",
    );
  const runtimeConfig = selectLiveRuntimeConfig(params.config);
  const owner =
    params.agentId ??
    (runtimeConfig
      ? (resolveSelectedSessionAgentId({ config: runtimeConfig, sessionKey: params.sessionKey }) ??
        tryResolveLegacyDataOwnerAgentId(runtimeConfig) ??
        tryResolveSoleAgentId(runtimeConfig))
      : undefined);
  const agentToolSearch = resolveAgentToolSearchOverride(runtimeConfig, owner);
  const agentScope =
    agentToolSearch === undefined ? undefined : { agentId: owner, config: runtimeConfig };
  const agentId = agentScope?.agentId ?? params.agentId;
  const modelProfile = params.runtimePlan
    ? params.runtimePlan.modelProfile
    : resolveBuiltInModelProfile(
        {
          providerId: params.modelProvider,
          canonicalModelId: params.modelId,
          wireModelId: params.model?.id,
          runtime: "embedded",
          task: "chat",
        },
        resolveModelProfileSelection(runtimeConfig, agentId),
      );
  const selectedToolConfig = selectAgentToolSurfaceRuntimeConfig(
    params,
    completionPrivateMessageOnly,
    runtimeConfig,
    modelProfile?.toolCatalog?.mode === "compact",
  );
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
  const codeModeOrigins: Partial<Record<keyof CodeModeConfig, CodeModeOrigin>> = {};
  const codeModeLimitAdjustments: CodeModeLimitAdjustment[] = [];
  const codeModeConfig = resolveCodeModeConfig(
    agentScope?.config ?? params.config,
    agentId,
    params.modelProvider && params.modelId
      ? { provider: params.modelProvider, modelId: params.modelId }
      : undefined,
    params.runtimePlan && modelProfile?.codeMode
      ? profileCodeModeDefaultsSchema.parse(modelProfile.codeMode.defaults)
      : modelProfile?.codeMode?.defaults,
    {
      source(field, source) {
        codeModeOrigins[field] =
          source === "profile"
            ? modelProfile?.codeMode?.origins[field]
            : source === "base"
              ? BASE_CODE_MODE_PROFILE.origins[field]
              : { kind: "configuration", scope: source };
      },
      adjustment: (adjustment) => codeModeLimitAdjustments.push(adjustment),
    },
  );
  if (params.codeModeOverride !== undefined) {
    codeModeConfig.enabled = params.codeModeOverride;
    codeModeOrigins.enabled = { kind: "runtime-override" };
  }
  const toolSearch = modelProfile?.toolSearch ?? BASE_TOOL_SEARCH_PROFILE;
  const toolSearchDefaults =
    params.runtimePlan && modelProfile?.toolSearch
      ? Object.freeze(profileToolSearchDefaultsSchema.parse(toolSearch.defaults))
      : toolSearch.defaults;
  const toolSearchLimitAdjustments: ToolSearchLimitAdjustment[] = [];
  const enabledOverride = disablesToolSearch ? undefined : agentToolSearch;
  const toolSearchConfig = resolveToolSearchConfig(
    toolSearchRuntimeConfig,
    toolSearchDefaults,
    (adjustment) => toolSearchLimitAdjustments.push(adjustment),
    enabledOverride,
  );
  const setting = toolSearchRuntimeConfig?.tools?.toolSearch;
  const authored = typeof setting === "object" ? setting : undefined;
  const settingOrigin = disablesToolSearch
    ? { kind: "runtime-override" as const }
    : selectedToolConfig !== runtimeConfig
      ? (modelProfile?.toolCatalog?.origin ?? { kind: "model-default" as const })
      : { kind: "configuration" as const };
  const toolSearchOrigins = {
    enabled:
      enabledOverride !== undefined
        ? { kind: "configuration" as const }
        : setting === undefined
          ? toolSearch.origins.enabled
          : settingOrigin,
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
    toolsAvailable &&
    (!isMemoryFlushRun || params.memoryFlushDispatcher === "code-mode") &&
    isCodeModeEngagedForModel(codeModeConfig, params.model);
  const toolSearchControlsEnabled =
    toolsAvailable && !codeModeControlsEnabled && toolSearchConfig.enabled;
  const editor = modelProfile?.editor;
  const patch =
    editor &&
    ((runtimeConfig && owner
      ? resolveAgentConfig(runtimeConfig, owner)?.tools?.exec?.applyPatch
      : undefined) ??
      runtimeConfig?.tools?.exec?.applyPatch);
  const narrowerPatchScope =
    editor?.preference === "apply_patch" &&
    patch?.workspaceOnly === true &&
    !resolveToolFsConfig({ cfg: runtimeConfig, agentId: owner }).workspaceOnly;
  const editorPreference =
    editor &&
    patch?.enabled === undefined &&
    !patch?.allowModels?.length &&
    !narrowerPatchScope &&
    !hasGlobalHooks("before_prompt_build")
      ? editor.preference
      : undefined;
  return {
    agentScope,
    editorPreference,
    codeModeConfig: Object.freeze(codeModeConfig),
    codeModeOrigins,
    codeModeLimitAdjustments,
    codeModeControlsEnabled,
    toolSearchControlsEnabled,
    toolSearchConfig,
    toolSearchEnabledOverride: enabledOverride,
    toolSearchProfileDefaults: toolSearchDefaults,
    toolSearchRuntimeConfig,
    toolSearchOrigins,
    toolSearchLimitAdjustments,
  };
}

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
