import {
  AgentHarnessPreflightError,
  buildAgentHookContextChannelFields,
  buildEmbeddedAttemptToolRunContext,
  embeddedAgentLog,
  filterProviderNormalizableTools,
  getPluginToolMeta,
  isHostScopedAgentToolActive,
  isSubagentSessionKey,
  normalizeAgentRuntimeTools,
  resolveAttemptSpawnWorkspaceDir,
  resolveSandboxContext,
  supportsModelTools,
  type AgentMessage,
  type RuntimeToolSchemaDiagnostic,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  applyEmbeddedToolGrant,
  applyGatewayToolPolicy,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { resolveAgentDir } from "openclaw/plugin-sdk/agent-runtime";
import {
  resolveCodexRecordingReader,
  resolveCodexScheduledToolProjectionFactory,
} from "openclaw/plugin-sdk/codex-mcp-projection";
import { isToolAllowed } from "openclaw/plugin-sdk/sandbox";
import {
  createStageTimingTracker,
  formatStageTimings,
  type StageTimingSummary,
} from "openclaw/plugin-sdk/time-runtime";
import { CODEX_NATIVE_TOOL_REQUIREMENTS } from "../../native-tool-policy.js";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import type { CodexComputerContextEpoch } from "./computer-context.js";
import {
  isCodexPairedNodeRemoteExecPlacementSandbox,
  isCodexRemoteExecPlacementSandbox,
  type CodexPluginConfig,
} from "./config.js";
import { isCodexDynamicToolCallable } from "./dynamic-tool-availability.js";
import {
  createCodexHostToolSurface,
  resolveCodexToolConstructionPlan,
} from "./dynamic-tool-construction-plan.js";
import {
  isForcedPrivateQaCodexRuntime,
  isSystemAgentOnlyCodexDynamicToolAllowlist,
  normalizeCodexDynamicToolName,
} from "./dynamic-tool-profile.js";
import { filterCodexDynamicTools } from "./filter-dynamic-tools.js";
import {
  resolveCodexNodeExecToolOverrides,
  prepareCodexNativeExecutionPolicyForRun,
  type CodexNativeExecutionPolicy,
  type PreparedCodexNativeExecutionPolicy,
} from "./native-execution-policy.js";
import type { CodexSandboxPolicy, CodexTurnEnvironmentParams } from "./protocol.js";
import { mapCodexAppServerRemoteWorkspacePath } from "./remote-workspace-path.js";
import { isCodexResponsesOAuthRun } from "./responses-oauth.js";
import type { CodexSandboxExecEnvironment } from "./sandbox-exec-server.js";
import type { CodexEffectiveSessionPermissionPolicy } from "./session-permission-policy.js";
import {
  CODEX_GATEWAY_EXEC_DYNAMIC_TOOL_NAME,
  CODEX_GATEWAY_PROCESS_DYNAMIC_TOOL_NAME,
  CODEX_NODE_EXEC_DYNAMIC_TOOL_NAME,
  createGatewayExecProjection,
  createGatewayProcessProjection,
  createNodeExecAliasDynamicTool,
  createSandboxShellProjection,
  isCodexDynamicToolExcluded,
  placeDisabledNativeShellToolsInDirectNamespace,
  type NodeExecAvailabilityRef,
} from "./shell-dynamic-tools.js";
import { filterCodexVisionTools } from "./vision-tools.js";
import { resolveCodexWebSearchPlan, type CodexNativeWebSearchSupport } from "./web-search.js";

type OpenClawCodingToolsOptions = Parameters<
  NonNullable<CodexRunAttemptParams["hostCapabilities"]["createToolSurfaceAsync"]>
>[0];

type OpenClawCodingToolsFactory =
  (typeof import("openclaw/plugin-sdk/agent-harness"))["createOpenClawCodingToolsAsync"];
type OpenClawDynamicTool = Awaited<ReturnType<OpenClawCodingToolsFactory>>[number];
type OpenClawSandboxContext = Awaited<ReturnType<typeof resolveSandboxContext>>;
type CodexDynamicToolBuildEvent = Parameters<NonNullable<CodexRunAttemptParams["onAgentEvent"]>>[0];
const CODEX_MEMORY_FLUSH_DYNAMIC_TOOL_ALLOW = new Set(["read", "write"]);

type DynamicToolBuildParams = {
  getConsumedUserMessages?: () => readonly AgentMessage[];
  getToolResultMaxBytes?: OpenClawCodingToolsOptions["getToolResultMaxBytes"];
  params: CodexRunAttemptParams;
  resolvedWorkspace: string;
  effectiveWorkspace: string;
  effectiveCwd?: string;
  localRecordingWorkspace?: boolean;
  sandboxSessionKey: string;
  sandbox: OpenClawSandboxContext;
  sessionPermissionPolicy?: CodexEffectiveSessionPermissionPolicy;
  nativeToolSurfaceEnabled?: boolean;
  hostedWebSearchSurfaceEnabled?: boolean;
  nativeExecutionPolicy?: PreparedCodexNativeExecutionPolicy;
  nativeProviderWebSearchSupport?: CodexNativeWebSearchSupport;
  runAbortController: AbortController;
  nodeExecAvailability?: NodeExecAvailabilityRef;
  sessionAgentId: string;
  policyAgentId: string;
  pluginConfig: CodexPluginConfig;
  profilerEnabled?: boolean;
  cronCreatorToolAllowlistRef?: OpenClawCodingToolsOptions["cronCreatorToolAllowlistRef"];
  cronCreatorToolAllowlistCaptureRef?: OpenClawCodingToolsOptions["cronCreatorToolAllowlistCaptureRef"];
  resolveCronCreatorToolAuthority?: Parameters<typeof createCodexHostToolSurface>[3];
  cronCreatorAuthorityUnavailableReason?: OpenClawCodingToolsOptions["cronCreatorAuthorityUnavailableReason"];
  ignoreDisableMessageTool?: boolean;
  ignoreRuntimePlan?: boolean;
  isHostScopedToolActive?: (toolName: string) => boolean;
  onYieldDetected: (message: string, acknowledgment?: string) => void;
  claimYieldCompletion?: OpenClawCodingToolsOptions["claimYieldCompletion"];
  onCodexAppServerEvent?: (event: CodexDynamicToolBuildEvent) => void;
  onPersistentWebSearchPolicyResolved?: (allowed: boolean) => void;
  onWebSearchPolicyResolved?: (allowed: boolean) => void;
  onMessageToolTargetResolved?: (requireExplicitMessageTarget: boolean) => void;
  computerContextEpoch?: CodexComputerContextEpoch;
  registerRunCleanup?: OpenClawCodingToolsOptions["registerRunCleanup"];
};
export function resolveCodexMessageToolProvider(
  params: Pick<CodexRunAttemptParams, "messageChannel" | "messageProvider">,
): string | undefined {
  return params.messageChannel ?? params.messageProvider;
}
export function resolveCodexAppServerHookChannelId(
  params: CodexRunAttemptParams,
  sandboxSessionKey: string,
): string | undefined {
  return buildAgentHookContextChannelFields({
    sessionKey: sandboxSessionKey,
    messageChannel: params.messageChannel,
    messageProvider: params.messageProvider,
    currentChannelId: params.currentChannelId,
    messageTo: params.messageTo,
  }).channelId;
}
const CODEX_DYNAMIC_TOOL_BUILD_WARN_TOTAL_MS = 1_000;
const CODEX_DYNAMIC_TOOL_BUILD_WARN_STAGE_MS = 500;
export function shouldWarnCodexDynamicToolBuildStageSummary(
  summary: StageTimingSummary,
  profilerEnabled = false,
): boolean {
  const totalWarnMs = profilerEnabled ? CODEX_DYNAMIC_TOOL_BUILD_WARN_TOTAL_MS : 10_000;
  const stageWarnMs = profilerEnabled ? CODEX_DYNAMIC_TOOL_BUILD_WARN_STAGE_MS : 5_000;
  return (
    summary.totalMs >= totalWarnMs ||
    summary.stages.some((stage) => stage.durationMs >= stageWarnMs)
  );
}
export async function buildDynamicTools(
  input: DynamicToolBuildParams,
): Promise<OpenClawDynamicTool[]> {
  const { params } = input;
  const messagePolicyParams = input.ignoreDisableMessageTool
    ? { ...params, disableMessageTool: false }
    : params;
  const toolRunContext = buildEmbeddedAttemptToolRunContext({
    ...params,
    forceMessageTool: shouldForceMessageTool(messagePolicyParams),
  });
  if (params.disableTools) {
    input.onWebSearchPolicyResolved?.(false);
    return [];
  }
  if (!supportsModelTools(params.model)) {
    input.onPersistentWebSearchPolicyResolved?.(false);
    input.onWebSearchPolicyResolved?.(false);
    return [];
  }
  const toolBuildStages = createStageTimingTracker();
  const modelHasVision = params.model.input?.includes("image") ?? false;
  const agentDir = params.agentDir ?? resolveAgentDir(params.config ?? {}, input.sessionAgentId);
  const preparedExecution =
    input.nativeExecutionPolicy ??
    (await prepareCodexNativeExecutionPolicyForRun(params, {
      agentId: input.policyAgentId,
      runtimeSessionKey: input.sandboxSessionKey,
      sandbox: input.sandbox,
    }));
  try {
    const nativeExecutionPolicy = preparedExecution.policy;
    const hostedWebSearchSurfaceEnabled =
      input.hostedWebSearchSurfaceEnabled ??
      (input.nativeToolSurfaceEnabled !== false || isCodexResponsesOAuthRun(params));
    const webSearchPlan = resolveCodexWebSearchPlan({
      config: params.config,
      disableTools: params.disableTools,
      nativeToolSurfaceEnabled: hostedWebSearchSurfaceEnabled,
      nativeProviderWebSearchSupport: input.nativeProviderWebSearchSupport,
    });
    const messageToolProvider = resolveCodexMessageToolProvider(params);
    const webFetchHostnameAllowlistRef: { value?: string[] } = {};
    const toolConstructionPlan = resolveCodexToolConstructionPlan(
      input.sandbox,
      input.nativeToolSurfaceEnabled,
      params.requireWorkspaceOnly,
    );
    const skillLibraryAuthoring = params.skillLibraryAuthoring;
    // The single-profile catalog can list workspace authoring even when this
    // caller defaults to personal. Only the separate per-turn build can run it.
    const catalogSkillLibraryAuthoring =
      input.ignoreRuntimePlan &&
      skillLibraryAuthoring?.defaultTarget === "personal" &&
      !skillLibraryAuthoring.multipleProfiles
        ? {
            ...skillLibraryAuthoring,
            defaultTarget: "workspace" as const,
            assertWorkspaceCurrent: () => {
              throw new Error("Workspace authoring is not available on this turn.");
            },
          }
        : skillLibraryAuthoring;
    const options: OpenClawCodingToolsOptions = {
      agentId: input.sessionAgentId,
      policyAgentId: input.policyAgentId,
      ...toolRunContext,
      runtimeToolAllowlist: params.exactToolGrant?.allow ?? toolRunContext.runtimeToolAllowlist,
      getCurrentUserMessages: () => {
        const opener =
          !params.skipPreparedUserTurnMessage &&
          params.userTurnTranscriptRecorder?.getPersistedMessage?.();
        return [...(opener ? [opener] : []), ...(input.getConsumedUserMessages?.() ?? [])];
      },
      exec: {
        ...params.execOverrides,
        ...(input.sessionPermissionPolicy ? { mode: input.sessionPermissionPolicy.execMode } : {}),
        ...resolveCodexNodeExecToolOverrides(nativeExecutionPolicy),
        config: params.config,
        elevated: params.bashElevated,
      },
      sessionPermissionPolicy: input.sessionPermissionPolicy
        ? { mode: input.sessionPermissionPolicy.mode, root: input.sessionPermissionPolicy.root }
        : undefined,
      sandbox: input.sandbox,
      requireWorkspaceOnly: params.requireWorkspaceOnly,
      ...(toolConstructionPlan ? { toolConstructionPlan } : {}),
      messageProvider: messageToolProvider,
      toolPolicyMessageProvider: params.messageProvider ?? params.messageChannel,
      ...(params.onToolResult
        ? {
            questionPrompt: { send: params.onToolResult, messageChannel: messageToolProvider },
          }
        : {}),
      inputProvenance: params.inputProvenance,
      trustedInternalHandoff: params.trustedInternalHandoff,
      allowGatewaySubagentBinding:
        params.allowGatewaySubagentBinding || isForcedPrivateQaCodexRuntime(),
      sessionKey: input.sandboxSessionKey,
      runSessionKey:
        params.sessionKey && params.sessionKey !== input.sandboxSessionKey
          ? params.sessionKey
          : undefined,
      sessionId: params.sessionId,
      runId: params.runId,
      memoryAudience: params.memoryAudience,
      conversationRecall: params.conversationRecall,
      agentDir,
      preparedModelRuntime: params.preparedModelRuntime,
      cwd: input.effectiveCwd ?? input.effectiveWorkspace,
      workspaceDir: input.effectiveWorkspace,
      spawnWorkspaceDir:
        input.effectiveCwd && input.effectiveCwd !== input.effectiveWorkspace
          ? input.resolvedWorkspace
          : resolveAttemptSpawnWorkspaceDir({
              sandbox: input.sandbox,
              resolvedWorkspace: input.resolvedWorkspace,
            }),
      config: params.config,
      skillsSnapshot: params.skillsSnapshot,
      ...(catalogSkillLibraryAuthoring
        ? { skillLibraryAuthoring: catalogSkillLibraryAuthoring }
        : {}),
      authProfileStore: params.toolAuthProfileStore ?? params.authProfileStore,
      abortSignal: input.runAbortController.signal,
      emitBeforeToolCallDiagnostics: false,
      modelProvider: params.model.provider,
      modelId: params.modelId,
      modelCompat: params.model.compat,
      modelApi: params.model.api,
      modelContextWindowTokens: params.contextTokenBudget ?? params.model.contextWindow,
      getToolResultMaxBytes: input.getToolResultMaxBytes,
      delegationCapability: params.delegationCapability,
      suppressManagedWebSearch: false,
      webFetchHostnameAllowlistRef,
      hookChannelId: resolveCodexAppServerHookChannelId(params, input.sandboxSessionKey),
      modelHasVision,
      ...(isCodexMemoryFlushRun(params) ||
      isCodexDynamicToolExcluded(input.pluginConfig, ["computer"])
        ? { computerTransport: null }
        : {}),
      computerContextEpoch: input.computerContextEpoch,
      oneShotCliRun: params.oneShotCliRun,
      registerRunCleanup: input.registerRunCleanup,
      requireExplicitMessageTarget:
        params.requireExplicitMessageTarget ?? isSubagentSessionKey(params.sessionKey),
      disableMessageTool: input.ignoreDisableMessageTool ? false : params.disableMessageTool,
      forceMessageTool: shouldForceMessageTool(messagePolicyParams),
      onYield: (message, acknowledgment) => {
        input.onYieldDetected(message, acknowledgment);
        input.onCodexAppServerEvent?.({
          stream: "codex_app_server.tool",
          data: { name: "sessions_yield", message },
        });
      },
      claimYieldCompletion: input.claimYieldCompletion,
      recordToolPrepStage: (name) => {
        toolBuildStages.mark(name);
      },
      onToolOutcome: params.onToolOutcome,
      isTurnTainted: params.isTurnTainted,
      allocateToolOutcomeOrdinal: params.allocateToolOutcomeOrdinal,
      cronCreatorToolAllowlistRef: input.cronCreatorToolAllowlistRef,
      cronCreatorToolAllowlistCaptureRef: input.cronCreatorToolAllowlistCaptureRef,
      cronCreatorAuthorityUnavailableReason: input.cronCreatorAuthorityUnavailableReason,
    };

    input.onMessageToolTargetResolved?.(options.requireExplicitMessageTarget === true);
    const allTools = await createCodexHostToolSurface(
      params,
      options,
      {
        cwd: input.effectiveCwd ?? input.effectiveWorkspace,
        nativeLocalExecution:
          input.nativeToolSurfaceEnabled === true &&
          nativeExecutionPolicy.nativeToolSurfaceAllowed &&
          nativeExecutionPolicy.effectiveExecHost === "gateway" &&
          !nativeExecutionPolicy.sandboxed
            ? true
            : undefined,
      },
      input.resolveCronCreatorToolAuthority,
    );
    toolBuildStages.mark("create-openclaw-coding-tools");
    const preNormalizationDiagnostics: RuntimeToolSchemaDiagnostic[] = [];
    const readableAllToolProjection = filterProviderNormalizableTools(allTools);
    preNormalizationDiagnostics.push(...readableAllToolProjection.diagnostics);
    const readableAllTools = [...readableAllToolProjection.tools];
    const memoryFlush = isCodexMemoryFlushRun(params);
    const disabledNativeSurface = memoryFlush || input.nativeToolSurfaceEnabled === false;
    const registerRecordingRead =
      (input.ignoreRuntimePlan || disabledNativeSurface) &&
      params.config?.gateway?.controlUi?.experimental?.audioRecordings === true;
    if (
      input.localRecordingWorkspace !== false &&
      (registerRecordingRead || resolveCodexRecordingReader(params.hostCapabilities))
    ) {
      const read = readableAllTools.find((tool) => tool.name === "read");
      if (read) {
        read.catalogMode = "direct-only";
      }
    }
    const normallyProfiledTools = filterCodexDynamicTools(readableAllTools, input.pluginConfig, {
      disabledNativeSurface: disabledNativeSurface
        ? {
            preserveShell:
              !memoryFlush &&
              input.sandbox?.enabled !== true &&
              nativeExecutionPolicy.effectiveExecHost !== "node",
          }
        : undefined,
    });
    const hostSystemAgentActive =
      input.isHostScopedToolActive?.("openclaw") ?? isHostScopedAgentToolActive("openclaw");
    const systemAgentTool =
      hostSystemAgentActive &&
      isSystemAgentOnlyCodexDynamicToolAllowlist(params.toolsAllow) &&
      readableAllTools.find(
        (tool) => tool.name === "openclaw" && tool.catalogMode === "direct-only",
      );
    const profileFilteredTools = systemAgentTool
      ? [systemAgentTool, ...normallyProfiledTools.filter((tool) => tool.name !== "openclaw")]
      : normallyProfiledTools;
    const codexFilteredTools = await addShellDynamicTools(
      memoryFlush
        ? normallyProfiledTools.filter((tool) =>
            CODEX_MEMORY_FLUSH_DYNAMIC_TOOL_ALLOW.has(normalizeCodexDynamicToolName(tool.name)),
          )
        : profileFilteredTools,
      readableAllTools,
      input,
      nativeExecutionPolicy,
    );
    toolBuildStages.mark("codex-filtering");
    const visionFilteredTools = filterCodexVisionTools(codexFilteredTools, {
      modelHasVision,
      nativeImageInspectionEnabled: input.nativeToolSurfaceEnabled === true,
    });
    toolBuildStages.mark("vision-filtering");
    const webSearchPresent =
      !webSearchPlan.suppressManagedWebSearch &&
      visionFilteredTools.some(
        (tool) => tool.name === "web_search" && isCodexDynamicToolCallable(tool),
      );
    const persistentCodexWebSearchSurface =
      params.config?.tools?.web?.search?.enabled !== false &&
      !isCodexDynamicToolExcluded(input.pluginConfig, ["web_search"]);
    const persistentHostedWebSearchEligible =
      resolveCodexWebSearchPlan({
        config: params.config,
        nativeProviderWebSearchSupport: input.nativeProviderWebSearchSupport,
      }).kind === "native-hosted";
    const webSearchPolicy = params.preparedWebSearchPolicy;
    let nativeWebSearchAllowed = false;
    let persistentWebSearchAllowed = webSearchPresent;
    if (
      (input.onPersistentWebSearchPolicyResolved ||
        (webSearchPlan.kind === "native-hosted" &&
          (input.onWebSearchPolicyResolved || webSearchPlan.webFetchHostnameAllowlist))) &&
      !webSearchPresent &&
      persistentCodexWebSearchSurface &&
      webSearchPolicy
    ) {
      if (
        webSearchPolicy.modelRef &&
        (webSearchPolicy.modelRef.provider !== params.model.provider ||
          webSearchPolicy.modelRef.model !== params.modelId)
      ) {
        throw new AgentHarnessPreflightError(
          "Native model changed after web search policy preparation. Retry the turn to prepare policy for the current model.",
        );
      }
      persistentWebSearchAllowed =
        webSearchPolicy.persistentAllowed &&
        (persistentHostedWebSearchEligible ||
          !webSearchPolicy.allowed ||
          isCodexMemoryFlushRun(params));
      nativeWebSearchAllowed =
        webSearchPlan.kind === "native-hosted" &&
        webSearchPolicy.allowed &&
        applyEmbeddedToolGrant(
          [{ name: "web_search" }],
          params.exactToolGrant ?? toolRunContext.runtimeToolAllowlist,
        ).length > 0 &&
        !isCodexMemoryFlushRun(params);
    }
    input.onPersistentWebSearchPolicyResolved?.(persistentWebSearchAllowed);
    const filteredTools = applyEmbeddedToolGrant(
      visionFilteredTools,
      params.exactToolGrant ?? toolRunContext.runtimeToolAllowlist,
      {
        toolMeta: getPluginToolMeta,
        toolAliases: (tool) => {
          const normalized = normalizeCodexDynamicToolName(tool.name);
          return normalized === "sandbox_exec" ||
            normalized === CODEX_GATEWAY_EXEC_DYNAMIC_TOOL_NAME ||
            normalized === CODEX_NODE_EXEC_DYNAMIC_TOOL_NAME
            ? ["exec"]
            : normalized === "sandbox_process" ||
                normalized === CODEX_GATEWAY_PROCESS_DYNAMIC_TOOL_NAME
              ? ["exec", "process"]
              : [];
        },
        onDenied: (tool) => (isCodexDynamicToolCallable(tool) ? undefined : tool),
      },
    );
    toolBuildStages.mark("allowlist-filter");
    const normalizedTools = normalizeAgentRuntimeTools({
      runtimePlan: input.ignoreRuntimePlan ? undefined : params.runtimePlan,
      tools: filteredTools,
      provider: params.provider,
      config: params.config,
      workspaceDir: input.effectiveWorkspace,
      env: process.env,
      modelId: params.modelId,
      modelApi: params.model.api,
      model: params.model,
      allowProviderRuntimePluginLoad:
        input.ignoreRuntimePlan || params.provider === "codex" ? false : undefined,
      onPreNormalizationSchemaDiagnostics: (diagnostics) =>
        preNormalizationDiagnostics.push(...diagnostics),
    });
    toolBuildStages.mark("runtime-normalization");
    const webSearchAllowed =
      nativeWebSearchAllowed ||
      (!webSearchPlan.suppressManagedWebSearch &&
        normalizedTools.some(
          (tool) => tool.name === "web_search" && isCodexDynamicToolCallable(tool),
        ));
    webFetchHostnameAllowlistRef.value = webSearchAllowed
      ? webSearchPlan.webFetchHostnameAllowlist
      : undefined;
    input.onWebSearchPolicyResolved?.(webSearchAllowed);
    const webSearchFilteredTools = webSearchPlan.suppressManagedWebSearch
      ? normalizedTools.filter((tool) => tool.name !== "web_search")
      : normalizedTools;
    const exposedTools = applyGatewayToolPolicy(
      placeDisabledNativeShellToolsInDirectNamespace(
        webSearchFilteredTools,
        input.nativeToolSurfaceEnabled,
      ),
      params.config,
    );
    if (preNormalizationDiagnostics.length > 0) {
      embeddedAgentLog.warn(
        `codex app-server quarantined ${preNormalizationDiagnostics.length} unsupported runtime tool schema${preNormalizationDiagnostics.length === 1 ? "" : "s"} before dynamic tool registration`,
        {
          runId: params.runId,
          sessionId: params.sessionId,
          diagnostics: preNormalizationDiagnostics.map((diagnostic) => ({
            index: diagnostic.toolIndex,
            tool: diagnostic.toolName,
            violations: diagnostic.violations.slice(0, 12),
            violationCount: diagnostic.violations.length,
          })),
        },
      );
    }
    const summary = toolBuildStages.snapshot();
    if (shouldWarnCodexDynamicToolBuildStageSummary(summary, input.profilerEnabled)) {
      const phase = input.ignoreRuntimePlan ? "registered-tools" : "runtime-tools";
      embeddedAgentLog.warn(
        `codex app-server dynamic tool build timings runId=${params.runId} sessionId=${params.sessionId} phase=${phase} totalMs=${summary.totalMs} stages=${formatStageTimings(summary.stages)}`,
        {
          runId: params.runId,
          sessionId: params.sessionId,
          phase,
          totalMs: summary.totalMs,
          stages: summary.stages,
          allToolCount: readableAllTools.length,
          codexFilteredToolCount: codexFilteredTools.length,
          visionFilteredToolCount: visionFilteredTools.length,
          filteredToolCount: filteredTools.length,
          normalizedToolCount: exposedTools.length,
          ignoreRuntimePlan: input.ignoreRuntimePlan === true,
          nativeToolSurfaceEnabled: input.nativeToolSurfaceEnabled === true,
        },
      );
    }
    return exposedTools;
  } finally {
    if (!input.nativeExecutionPolicy) {
      preparedExecution.release();
    }
  }
}
function isCodexHostExecutionRequired(
  params: Pick<CodexRunAttemptParams, "hostCapabilities">,
): boolean {
  return params.hostCapabilities.preparedEnvironment?.().hostExecutionRequired === true;
}
export function shouldEnableCodexAppServerHostedWebSearchSurface(
  params: CodexRunAttemptParams,
  sandbox: OpenClawSandboxContext | undefined,
  options: {
    agentId?: string;
    runtimeSessionKey?: string;
    sandboxExecServerEnabled?: boolean;
    nativeExecutionPolicy: PreparedCodexNativeExecutionPolicy;
  },
): boolean {
  if (params.disableTools) {
    return false;
  }
  if (isCodexResponsesOAuthRun(params)) {
    return true;
  }
  if (
    params.requireWorkspaceOnly === true ||
    params.pluginHarnessToolPolicyRestricted === true ||
    isCodexMemoryFlushRun(params) ||
    params.oneShotCliRun === true
  ) {
    return false;
  }
  if (!options.nativeExecutionPolicy.policy.nativeToolSurfaceAllowed) {
    return false;
  }
  const toolsAllow = params.toolsAllow;
  return (
    (toolsAllow === undefined ||
      toolsAllow.some((name) => normalizeCodexDynamicToolName(name) === "*")) &&
    canCodexAppServerNativeToolSurfaceHonorSandbox(sandbox, options)
  );
}
export function shouldEnableCodexAppServerNativeToolSurface(
  params: CodexRunAttemptParams,
  sandbox: OpenClawSandboxContext | undefined,
  options: {
    agentId?: string;
    runtimeSessionKey?: string;
    sandboxExecServerEnabled?: boolean;
    nativeExecutionPolicy: PreparedCodexNativeExecutionPolicy;
  },
): boolean {
  if (isCodexResponsesOAuthRun(params) || isCodexHostExecutionRequired(params)) {
    return false;
  }
  return shouldEnableCodexAppServerHostedWebSearchSurface(params, sandbox, options);
}
function canCodexAppServerNativeToolSurfaceHonorSandbox(
  sandbox: OpenClawSandboxContext | undefined,
  options: { sandboxExecServerEnabled?: boolean } = {},
): boolean {
  if (!sandbox?.enabled) {
    return true;
  }
  return (
    options.sandboxExecServerEnabled === true &&
    (sandbox.backend || isCodexRemoteExecPlacementSandbox(sandbox)) &&
    CODEX_NATIVE_TOOL_REQUIREMENTS.every((toolName) => isToolAllowed(sandbox.tools, toolName))
  );
}
function isCodexMemoryFlushRun(
  params?: Pick<CodexRunAttemptParams, "trigger" | "memoryFlushWritePath">,
): boolean {
  return params?.trigger === "memory" && Boolean(params.memoryFlushWritePath?.trim());
}
export function shouldRequireCodexSandboxExecServerEnvironment(params: {
  sandbox?: OpenClawSandboxContext;
  nativeToolSurfaceEnabled: boolean;
  sandboxExecServerEnabled: boolean;
  pluginConfig?: CodexPluginConfig;
}): boolean {
  if (
    params.pluginConfig?.appServer?.workerHostedCloud &&
    isCodexPairedNodeRemoteExecPlacementSandbox(params.sandbox)
  ) {
    return false;
  }
  return Boolean(
    isCodexRemoteExecPlacementSandbox(params.sandbox) ||
    (params.sandbox?.enabled && params.nativeToolSurfaceEnabled && params.sandboxExecServerEnabled),
  );
}
export function resolveCodexSandboxEnvironmentSelection(
  environment: CodexSandboxExecEnvironment | undefined,
  nativeToolSurfaceEnabled: boolean,
): CodexTurnEnvironmentParams[] | undefined {
  return nativeToolSurfaceEnabled ? (environment ? [environment] : undefined) : [];
}
export function resolveCodexAppServerExecutionCwd(params: {
  effectiveCwd: string;
  localWorkspaceRoot: string;
  environment?: Pick<CodexSandboxExecEnvironment, "cwd">;
  nativeToolSurfaceEnabled: boolean;
  remoteWorkspaceRoot?: string;
}): string {
  const cwd =
    params.environment && params.nativeToolSurfaceEnabled
      ? params.environment.cwd
      : params.effectiveCwd;
  return mapCodexAppServerRemoteWorkspacePath({
    value: cwd,
    localWorkspaceRoot: params.localWorkspaceRoot,
    remoteWorkspaceRoot: params.remoteWorkspaceRoot,
  });
}
export function resolveCodexExternalSandboxPolicyForOpenClawSandbox(
  sandbox: OpenClawSandboxContext | undefined,
): CodexSandboxPolicy | undefined {
  if (sandbox?.backendId === "node" && isCodexPairedNodeRemoteExecPlacementSandbox(sandbox)) {
    return undefined;
  }
  const backendId = sandbox?.backendId.trim().toLowerCase();
  const dockerNetwork = backendId === "docker" || backendId === "podman";
  const network = dockerNetwork ? sandbox?.docker?.network?.trim().toLowerCase() : undefined;
  return {
    type: "externalSandbox",
    networkAccess: !dockerNetwork || (network && network !== "none") ? "enabled" : "restricted",
  };
}
export function disableCodexPluginThreadConfig(config: CodexPluginConfig = {}): CodexPluginConfig {
  return {
    ...config,
    codexPlugins: {
      ...config.codexPlugins,
      enabled: false,
    },
  };
}
async function addShellDynamicTools(
  filteredTools: OpenClawDynamicTool[],
  allTools: OpenClawDynamicTool[],
  input: DynamicToolBuildParams,
  executionPolicy: CodexNativeExecutionPolicy,
): Promise<OpenClawDynamicTool[]> {
  if (isCodexMemoryFlushRun(input.params)) {
    return filteredTools;
  }
  const execTool = allTools.find(
    (tool) =>
      normalizeCodexDynamicToolName(tool.name) === "exec" && isCodexDynamicToolCallable(tool),
  );
  if (!execTool) {
    return filteredTools;
  }
  const processTool = allTools.find(
    (tool) =>
      normalizeCodexDynamicToolName(tool.name) === "process" && isCodexDynamicToolCallable(tool),
  );
  const existingNames = new Set(
    filteredTools.map((tool) => normalizeCodexDynamicToolName(tool.name)),
  );
  const additions: OpenClawDynamicTool[] = [];
  if (
    executionPolicy.nativeToolSurfaceAllowed &&
    input.sandbox?.enabled &&
    input.sandbox.backendId.trim() &&
    input.nativeToolSurfaceEnabled === false &&
    !isCodexDynamicToolExcluded(input.pluginConfig, [
      "exec",
      "sandbox_exec",
      "process",
      "sandbox_process",
    ])
  ) {
    additions.push(createSandboxShellProjection(execTool, "exec"));
    if (processTool) {
      additions.push(createSandboxShellProjection(processTool, "process"));
    }
  }
  if (
    input.nativeToolSurfaceEnabled === true &&
    input.sandbox?.enabled !== true &&
    executionPolicy.nativeToolSurfaceAllowed &&
    executionPolicy.effectiveExecHost === "gateway" &&
    !isCodexDynamicToolExcluded(input.pluginConfig, [
      "exec",
      CODEX_GATEWAY_EXEC_DYNAMIC_TOOL_NAME,
    ]) &&
    !existingNames.has(CODEX_GATEWAY_EXEC_DYNAMIC_TOOL_NAME)
  ) {
    const processAliasAvailable = Boolean(
      processTool &&
      !isCodexDynamicToolExcluded(input.pluginConfig, [
        "process",
        CODEX_GATEWAY_PROCESS_DYNAMIC_TOOL_NAME,
      ]) &&
      !existingNames.has(CODEX_GATEWAY_PROCESS_DYNAMIC_TOOL_NAME),
    );
    const createProjection = resolveCodexScheduledToolProjectionFactory(
      input.params.hostCapabilities,
    );
    if (createProjection) {
      additions.push(
        createGatewayExecProjection(createProjection, execTool, {
          processAliasAvailable,
          ...(input.sessionPermissionPolicy?.mode === "guarded" ? { ask: "always" } : {}),
        }),
      );
      if (processAliasAvailable && processTool) {
        additions.push(createGatewayProcessProjection(createProjection, processTool));
      }
    }
  }
  if (
    (executionPolicy.effectiveExecHost === "node" ||
      (executionPolicy.requestedExecHost === "auto" &&
        executionPolicy.effectiveExecHost === "gateway")) &&
    !isCodexDynamicToolExcluded(input.pluginConfig, ["exec", CODEX_NODE_EXEC_DYNAMIC_TOOL_NAME]) &&
    !existingNames.has(CODEX_NODE_EXEC_DYNAMIC_TOOL_NAME)
  ) {
    const nodeExec = await createNodeExecAliasDynamicTool(
      execTool,
      executionPolicy.node,
      input.runAbortController.signal,
      input.nodeExecAvailability,
      { config: input.params.config, agentId: input.policyAgentId },
    );
    if (nodeExec) {
      additions.push(nodeExec);
    }
  }
  return additions.length ? [...filteredTools, ...additions] : filteredTools;
}
function shouldForceMessageTool(params: CodexRunAttemptParams): boolean {
  return (
    params.disableMessageTool !== true && params.sourceReplyDeliveryMode === "message_tool_only"
  );
}
