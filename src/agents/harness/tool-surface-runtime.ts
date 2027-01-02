import type { AgentToolSurfacePresentation } from "../../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { hasGlobalHooks } from "../../plugins/hook-runner-global.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import {
  finalizeAgentToolAvailability,
  isAgentToolExecutionAvailable,
} from "../agent-tool-availability.js";
import type { HookContext } from "../agent-tools.before-tool-call.js";
import {
  CODE_MODE_EXEC_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
  createCodeModeTools,
  resolveCodeModeConfig,
} from "../code-mode.js";
import { mergeForcedEmbeddedAttemptToolsAllow } from "../embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { gateEmbeddedAttemptToolsAllow } from "../embedded-agent-runner/run/attempt-tools-allow-gate.js";
import {
  resolveExecDefaultsAsync,
  type ExecPolicyOverrides,
  type ResolveExecDefaultsParams,
} from "../exec-defaults.js";
import { resolveExecToolConfig, resolveModelExecCeilings } from "../lazy-exec-tool.js";
import { filterLocalModelLeanTools } from "../local-model-lean.js";
import { createParticipationToolGate } from "../participation-ceiling.js";
import { prepareCoreToolPolicy } from "../prepared-tool-surface.js";
import type { ScheduledToolPolicyContext } from "../scheduled-tool-policy.js";
import { projectEffectiveExecPolicy } from "../session-permission-exec-mode.js";
import { createToolPolicyMatcher } from "../tool-policy-match.js";
import { filterRuntimeCompatibleTools } from "../tool-schema-projection.js";
import { boundPreparedToolSearchConfig, copyToolSearchConfig } from "../tool-search-config.js";
import { TOOL_SEARCH_CONTROL_TOOL_NAMES } from "../tool-search-protocol.js";
import {
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  createToolSearchTools,
  type ToolSearchCatalogToolExecutor,
  type ToolSearchToolContext,
} from "../tool-search.js";
import { applyAgentToolSurfaceCatalog } from "../tool-surface-plan.js";
import type { AgentToolSurfacePlanParams } from "../tool-surface-plan.js";
import type { AnyAgentTool } from "../tools/common.js";
import { createAgentHarnessPromptToolPolicy } from "./prompt-tool-policy.js";

const CODE_MODE_CONTROL_ALLOWLIST_NAMES = [CODE_MODE_EXEC_TOOL_NAME, CODE_MODE_WAIT_TOOL_NAME];

type PreparedToolSurface = Pick<
  Parameters<typeof createCodeModeTools>[0],
  "abortSignal" | "executeTool" | "toolExecutionAllow" | "codeModeSkills"
> &
  Pick<
    Parameters<typeof prepareCoreToolPolicy>[0],
    "sessionPermissionPolicy" | "requireWorkspaceOnly"
  > & {
    preserveToolNames: Iterable<string>;
    sandboxedWorkspace?: boolean;
    scheduledExecTarget?: ScheduledToolPolicyContext["execTarget"];
    execOverrides?: Parameters<typeof projectEffectiveExecPolicy>[0]["overrides"];
    pinnedTools?: readonly { name: string }[];
  };

export type AgentHarnessToolSurfaceRuntimeParams = Omit<
  AgentToolSurfacePlanParams,
  "forceDirectMessageTool" | "toolsEnabled" | "isRawModelRun"
> & {
  abortSignal?: AbortSignal;
  subagentResultSource?: Parameters<typeof createCodeModeTools>[0]["subagentResultSource"];
  executeTool?: ToolSearchCatalogToolExecutor;
  toolResultMiddlewareRuntime?: ToolSearchToolContext["toolResultMiddlewareRuntime"];
  presentation?: AgentToolSurfacePresentation;
  forceMessageTool?: boolean;
  isRawModelRun?: boolean;
  model?: { contextWindow?: number };
  contextTokenBudget?: number;
  modelToolsEnabled: boolean;
  supportsDeferredToolCalls?: boolean;
  prompt?: string;
  runId?: string;
  runtimeToolAllowlist?: readonly string[];
  preparedToolOverrideAllowlist?: readonly string[];
  sessionId?: string;
  scheduledToolPolicy?: ScheduledToolPolicyContext;
  sourceReplyDeliveryMode?: string;
};

type ModelToolPlan = ReturnType<
  typeof import("../tool-surface-model-plan.js").resolveAgentToolSurfacePlan
>;

type PreparedPlan = Pick<
  ModelToolPlan,
  | "codeModeConfig"
  | "codeModeControlsEnabled"
  | "toolSearchControlsEnabled"
  | "toolSearchConfig"
  | "toolSearchRuntimeConfig"
> & {
  editorPreference?: ModelToolPlan["editorPreference"];
  toolSearchProfileDefaults: ModelToolPlan["toolSearchProfileDefaults"] | undefined;
  agentScope?: Pick<AgentToolSurfacePlanParams, "agentId" | "config">;
  toolSearchEnabledOverride?: boolean;
  exactGrantDisabledControls?: boolean;
};

export async function resolveEditorExecPolicy(
  params: ResolveExecDefaultsParams,
): Promise<ExecPolicyOverrides> {
  try {
    const exec = await resolveExecDefaultsAsync(params);
    return { host: exec.effectiveHost, security: exec.security, ask: exec.ask };
  } catch {
    return { security: "deny" };
  }
}

function hasCallableCoreTool(tools: AnyAgentTool[], name: string) {
  return tools.some(
    (tool) => tool.name === name && !getPluginToolMeta(tool) && isAgentToolExecutionAvailable(tool),
  );
}

function resolveHiddenEditors(
  tools: AnyAgentTool[],
  preference: NonNullable<PreparedPlan["editorPreference"]>,
  preserveToolNames: Iterable<string>,
  pinnedTools: PreparedToolSurface["pinnedTools"],
  deferSelection: boolean,
) {
  const patch = ["apply_patch"];
  const editWrite = ["edit", "write"];
  const [preferred, hidden] =
    preference === "apply_patch" ? [patch, editWrite] : [editWrite, patch];
  if (
    pinnedTools?.some((tool) => hidden.includes(tool.name)) &&
    (!deferSelection || !preferred.every((name) => pinnedTools.some((tool) => tool.name === name)))
  ) {
    return undefined;
  }
  if (!preferred.every((name) => hasCallableCoreTool(tools, name))) {
    return undefined;
  }
  const allow = [...preserveToolNames];
  if (allow.length && hidden.some(createToolPolicyMatcher({ allow }, false))) {
    return undefined;
  }
  return new Set(
    tools
      .filter((tool) => hidden.includes(tool.name) && !getPluginToolMeta(tool))
      .map((tool) => tool.name),
  );
}

export function prepareAgentHarnessToolSurface(
  input: AgentHarnessToolSurfaceRuntimeParams,
  presentation: AgentToolSurfacePresentation,
) {
  const toolSearchOmitted =
    input.config !== undefined && input.config.tools?.toolSearch === undefined;
  const params = {
    ...input,
    presentation,
    config: {
      tools: {
        codeMode: presentation.codeMode,
        ...(toolSearchOmitted ? {} : { toolSearch: presentation.toolSearch }),
      },
    },
  };
  const plan: PreparedPlan = {
    codeModeConfig: Object.freeze(resolveCodeModeConfig(params.config)),
    codeModeControlsEnabled: presentation.codeMode.enabled,
    toolSearchControlsEnabled: presentation.toolSearch.enabled,
    toolSearchConfig: boundPreparedToolSearchConfig(presentation.toolSearch),
    toolSearchProfileDefaults: undefined,
    toolSearchRuntimeConfig: {
      tools: { codeMode: presentation.codeMode, toolSearch: presentation.toolSearch },
    },
  };
  return { params, plan };
}

export function createPreparedAgentHarnessToolSurfaceRuntime(
  input: Omit<AgentHarnessToolSurfaceRuntimeParams, "trigger"> & {
    presentation: AgentToolSurfacePresentation;
  },
) {
  const { params, plan } = prepareAgentHarnessToolSurface(input, input.presentation);
  return createAgentHarnessToolSurfaceRuntimeFromPlan(params, plan);
}

export function createAgentHarnessToolSurfaceRuntimeFromPlan(
  input: AgentHarnessToolSurfaceRuntimeParams,
  plan: PreparedPlan,
  pluginExecutionAuthority?: AdmittedRunOperatorAuthority,
  resolvePreserveToolNames?: (runtimeToolAllowlist: string[] | undefined) => string[],
) {
  const params = plan.agentScope ? { ...input, ...plan.agentScope } : input;
  const presentation = params.presentation;
  if (params.supportsDeferredToolCalls === false && plan.toolSearchConfig.mode === "directory") {
    plan.toolSearchConfig = boundPreparedToolSearchConfig({
      ...plan.toolSearchConfig,
      mode: "tools",
    });
    plan.toolSearchRuntimeConfig = {
      ...plan.toolSearchRuntimeConfig,
      tools: {
        ...plan.toolSearchRuntimeConfig?.tools,
        toolSearch: copyToolSearchConfig(plan.toolSearchConfig),
      },
    };
  }
  const {
    codeModeControlsEnabled,
    toolSearchControlsEnabled,
    toolSearchConfig,
    toolSearchRuntimeConfig,
  } = plan;
  const toolSearchCatalogRef =
    toolSearchControlsEnabled || codeModeControlsEnabled ? createToolSearchCatalogRef() : undefined;
  const runtimeToolAllowlist = mergeForcedEmbeddedAttemptToolsAllow(params.runtimeToolAllowlist, {
    forceToolNames: [
      ...(toolSearchControlsEnabled ? TOOL_SEARCH_CONTROL_TOOL_NAMES : []),
      ...(codeModeControlsEnabled ? CODE_MODE_CONTROL_ALLOWLIST_NAMES : []),
    ],
  });
  const toolSearchCatalogExecutor =
    toolSearchControlsEnabled || codeModeControlsEnabled ? params.executeTool : undefined;
  let runtimePreserveToolNames: string[] | undefined;
  const preserveRuntimeTools = () =>
    (runtimePreserveToolNames ??= resolvePreserveToolNames?.(runtimeToolAllowlist) ?? []);
  const compactTools = (
    tools: AnyAgentTool[],
    options: {
      hookContext?: HookContext;
      localModelLeanApplied?: boolean;
      prepared?: PreparedToolSurface;
    } = {},
  ) => {
    const prepared = options.prepared;
    const preserveToolNames =
      prepared?.preserveToolNames ??
      (options.localModelLeanApplied ? undefined : preserveRuntimeTools());
    const projectedUncompactedTools =
      prepared || options.localModelLeanApplied
        ? tools
        : filterLocalModelLeanTools({
            ...params,
            tools,
            preserveToolNames,
          });
    let effectiveTools = prepared
      ? projectedUncompactedTools
      : filterRuntimeCompatibleTools(projectedUncompactedTools).tools;
    const deferSelection = Boolean(
      plan.editorPreference && (prepared?.pinnedTools || hasGlobalHooks("before_prompt_build")),
    );
    let hiddenEditors =
      plan.editorPreference &&
      resolveHiddenEditors(
        effectiveTools,
        plan.editorPreference,
        preserveToolNames ?? preserveRuntimeTools(),
        prepared?.pinnedTools,
        deferSelection,
      );
    if (hiddenEditors?.size && plan.editorPreference === "apply_patch") {
      const scope = prepareCoreToolPolicy({
        config: params.config,
        agentId: params.agentId,
        trigger: params.trigger,
        pluginExecutionAuthority,
        sessionPermissionPolicy: prepared?.sessionPermissionPolicy,
        requireWorkspaceOnly: prepared?.requireWorkspaceOnly,
      });
      if (scope.applyPatchWorkspaceOnly && !scope.workspaceOnly) {
        hiddenEditors = undefined;
      }
    }
    if (hiddenEditors?.size) {
      const agent = { cfg: params.config, agentId: params.agentId };
      const exec = projectEffectiveExecPolicy({
        base: resolveExecToolConfig(agent),
        overrides: prepared?.execOverrides,
        permissionPolicy: prepared?.sessionPermissionPolicy,
        participationCeiling: pluginExecutionAuthority?.participationCeiling,
        scheduledExecTarget:
          prepared?.scheduledExecTarget ?? params.scheduledToolPolicy?.execTarget,
        modelExecCeilings: resolveModelExecCeilings({
          ...agent,
          modelProvider: params.modelProvider,
          modelId: params.modelId,
        }),
      });
      if (
        prepared?.sandboxedWorkspace ||
        !hasCallableCoreTool(effectiveTools, "exec") ||
        (exec.security !== undefined && exec.security !== "full") ||
        (exec.ask !== undefined && exec.ask !== "off") ||
        exec.host === "node" ||
        exec.host === "sandbox" ||
        exec.participationDenyMisses
      ) {
        hiddenEditors =
          hiddenEditors.has("edit") && hasCallableCoreTool(effectiveTools, "write")
            ? new Set(["edit"])
            : undefined;
      }
    }
    const deferredEditors = deferSelection ? hiddenEditors : undefined;
    if (hiddenEditors?.size && !deferredEditors) {
      effectiveTools = effectiveTools.filter(
        (tool) => !hiddenEditors?.has(tool.name) || getPluginToolMeta(tool) !== undefined,
      );
    }
    const codeModeSkills = prepared?.codeModeSkills ?? presentation?.skills;
    const createControls = codeModeControlsEnabled
      ? createCodeModeTools
      : toolSearchControlsEnabled &&
          !effectiveTools.some((tool) => TOOL_SEARCH_CONTROL_TOOL_NAMES.has(tool.name))
        ? createToolSearchTools
        : undefined;
    const participationCeiling = pluginExecutionAuthority?.participationCeiling;
    const gateParticipation =
      participationCeiling && createParticipationToolGate(participationCeiling, getPluginToolMeta);
    const createdControls = createControls
      ? createControls({
          ...params,
          pluginExecutionAuthority,
          codeModeConfig: plan.codeModeConfig,
          runtimeConfig: codeModeControlsEnabled ? params.config : toolSearchRuntimeConfig,
          toolSearchConfig,
          modelContextWindowTokens: params.contextTokenBudget ?? params.model?.contextWindow,
          catalogRef: toolSearchCatalogRef,
          abortSignal: prepared?.abortSignal ?? params.abortSignal,
          executeTool: prepared?.executeTool ?? params.executeTool,
          toolExecutionAllow: prepared?.toolExecutionAllow,
          codeModeSkills,
        })
      : [];
    const controls =
      params.toolsAllow === undefined && params.runtimeToolAllowlist?.length === 0
        ? gateEmbeddedAttemptToolsAllow(createdControls, [])
        : gateParticipation && !codeModeControlsEnabled
          ? createdControls.map((tool) => gateParticipation(tool) ?? tool)
          : createdControls;
    const compacted = applyAgentToolSurfaceCatalog({
      ...params,
      tools: [...controls, ...effectiveTools],
      toolSearchRuntimeConfig,
      codeModeControlsEnabled,
      toolSearchConfig,
      catalogRef: toolSearchCatalogRef,
      toolHookContext: options.hookContext,
      toolExecutionAllow: prepared?.toolExecutionAllow,
      codeModeSkills,
    });
    const projectedCompactedTools =
      !prepared && options.localModelLeanApplied
        ? compacted.tools
        : filterLocalModelLeanTools({
            ...params,
            tools: compacted.tools,
            sessionKey: prepared ? undefined : params.sessionKey,
            preserveToolNames,
          });
    const schemaProjection = filterRuntimeCompatibleTools(projectedCompactedTools);
    effectiveTools = schemaProjection.tools;
    if (!compacted.catalogRegistered) {
      finalizeAgentToolAvailability(effectiveTools, {
        toolExecutionAllow: prepared?.toolExecutionAllow,
      });
    }
    return {
      tools: effectiveTools,
      catalog: compacted,
      projectedTools: projectedCompactedTools,
      diagnostics: schemaProjection.diagnostics,
      hiddenEditors,
      deferredEditors,
      promptToolPolicy: createAgentHarnessPromptToolPolicy({
        deferredEditors,
        diagnosticIdentity: params,
        tools: effectiveTools,
        catalogRef: toolSearchCatalogRef,
        codeModeControlsEnabled,
        catalogPrompt:
          toolSearchControlsEnabled || codeModeControlsEnabled
            ? {
                config: codeModeControlsEnabled ? params.config : toolSearchRuntimeConfig,
                agentId: params.agentId,
                sessionKey: params.sessionKey,
                contextTokenBudget: params.contextTokenBudget ?? params.model?.contextWindow,
                toolSearchConfig,
              }
            : undefined,
      }),
    };
  };
  return {
    plan,
    codeModeControlsEnabled,
    compactTools,
    config: toolSearchControlsEnabled ? toolSearchRuntimeConfig : params.config,
    includeToolSearchControls: toolSearchControlsEnabled,
    runtimeToolAllowlist,
    toolSearchCatalogRef,
    toolSearchControlsEnabled,
    cleanup: () => clearToolSearchCatalog({ catalogRef: toolSearchCatalogRef }),
    toolSearchCatalogExecutor,
  };
}
