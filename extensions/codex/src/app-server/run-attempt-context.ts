import {
  bootstrapHarnessContextEngine,
  buildAgentHookContextChannelFields,
  buildHarnessContextEngineRuntimeContext,
  CODEX_APP_SERVER_CONTEXT_ENGINE_HOST,
  embeddedAgentLog,
  getAgentHarnessHookRunner,
  isHostScopedAgentToolActive,
  resolveContextEngineOwnerPluginId,
  runHarnessContextEngineMaintenance,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  buildCodexOpenClawPromptContext,
  prepareCodexWatchedSessionsContext,
  readMirroredSessionHistoryMessages,
  renderCodexSkillsInstructions,
} from "./attempt-context.js";
import { buildCodexWorkspaceBootstrapContext } from "./attempt-workspace-context.js";
import { codexCompactedHistoryStart } from "./context-compaction-activity.js";
import {
  resolveCodexContextEngineProjectionMaxChars,
  resolveCodexContinuityProjectionMaxChars,
  type CodexProjectedContextRange,
} from "./context-engine-projection.js";
import { joinPresentSections } from "./developer-instruction-sections.js";
import { isSystemAgentOnlyCodexDynamicToolAllowlist } from "./dynamic-tool-profile.js";
import type { JsonValue } from "./protocol.js";
import type { CodexAttemptRuntime } from "./run-attempt-runtime.js";
import type { CodexAttemptTools } from "./run-attempt-tool-setup.js";
import type { CodexContextEngineThreadBootstrapProjection } from "./thread-context-engine.js";
import {
  buildDeveloperInstructions,
  resolveCodexOpenClawBaseInstructions,
} from "./thread-prompt.js";
import { CODEX_DIRECT_TOOL_ENDPOINT_THREAD_CONFIG } from "./thread-requests.js";

export async function prepareCodexAttemptContext(
  runtime: CodexAttemptRuntime,
  attemptTools: CodexAttemptTools,
) {
  const {
    connection,
    runtimeParams,
    preparedRuntimePrompt,
    effectiveContextWindowInfo,
    effectiveContextTokenBudget,
    effectiveRuntimeProviderId,
    effectiveRuntimeModelId,
    hookChannelId,
  } = runtime;
  const {
    params,
    sessionAgentId,
    contextSessionKey,
    activeContextEngine,
    initialStartupBindingHadInactiveThreadBootstrap,
    effectiveWorkspace,
    effectiveCwd,
    agentDir,
    usesSupervisionConnection,
    resolvedWorkspace,
    sandbox,
  } = connection;
  const { toolBridge } = attemptTools;
  const activeTranscriptTarget = {
    agentId: sessionAgentId,
    sessionFile: runtimeParams.sessionFile,
    sessionId: runtimeParams.sessionId,
    sessionKey: contextSessionKey,
    sessionTarget: params.sessionTarget,
  };
  const hookRunner = getAgentHarnessHookRunner();
  let historyTail: { contextStartTimestamp?: number } | undefined;
  const readFencedHistory = async (
    startAtSecondNewest?: ReturnType<typeof codexCompactedHistoryStart>,
  ) => {
    const transcriptReadFence = params.userTurnTranscriptRecorder?.getAdmissionReceipt();
    const messages = await readMirroredSessionHistoryMessages({
      ...activeTranscriptTarget,
      signal: connection.runAbortController.signal,
      ...(transcriptReadFence ? { admission: transcriptReadFence } : {}),
      ...(startAtSecondNewest ? { startAtSecondNewest } : {}),
      onHistoryTail: (contextStartTimestamp) => {
        historyTail = { contextStartTimestamp };
      },
    });
    connection.runAbortController.signal.throwIfAborted();
    return await connection.withCurrent(() => {
      connection.assertCurrent();
      return messages;
    });
  };
  const { startupBinding: resumedBinding } = connection.mutable;
  const coveredThrough = Date.parse(resumedBinding?.historyCoveredThrough ?? "");
  const resumesCompactedThread =
    resumedBinding?.threadId &&
    Number.isFinite(coveredThrough) &&
    (!params.hostCapabilities.prepareBoundedSeed || effectiveContextTokenBudget) &&
    !activeContextEngine &&
    !usesSupervisionConnection &&
    !params.continuation &&
    !params.pluginRuntimeRefreshMessages;
  const skipHistory = !activeContextEngine && initialStartupBindingHadInactiveThreadBootstrap;
  const messages = skipHistory
    ? []
    : ((await readFencedHistory(
        resumesCompactedThread
          ? codexCompactedHistoryStart(
              coveredThrough,
              Boolean(
                hookRunner?.hasHooks("before_prompt_build") ||
                hookRunner?.hasHooks("agent_turn_prepare"),
              ),
            )
          : undefined,
      )) ?? []);
  const historyState = {
    complete: skipHistory ? !resumesCompactedThread : !historyTail,
    ...historyTail,
    messages,
  };
  const readCompleteHistory = async () => {
    if (!historyState.complete) {
      historyState.messages = (await readFencedHistory()) ?? historyState.messages;
      historyState.complete = true;
    }
    return historyState.messages;
  };
  const hadSessionTranscriptState = historyState.messages.length > 0;
  const hookContextWindowFields = {
    ...(effectiveContextWindowInfo?.tokens
      ? { contextTokenBudget: effectiveContextWindowInfo.tokens }
      : effectiveContextTokenBudget
        ? { contextTokenBudget: effectiveContextTokenBudget }
        : {}),
    ...(effectiveContextWindowInfo?.source
      ? { contextWindowSource: effectiveContextWindowInfo.source }
      : {}),
    ...(effectiveContextWindowInfo?.referenceTokens
      ? { contextWindowReferenceTokens: effectiveContextWindowInfo.referenceTokens }
      : {}),
  };
  const hookContext = {
    runId: params.runId,
    historyTarget: params.sessionTarget,
    config: params.config,
    agentId: sessionAgentId,
    sessionKey: contextSessionKey,
    sessionId: params.sessionId,
    workspaceDir: params.workspaceDir,
    ...(!usesSupervisionConnection &&
    connection.mutable.startupBinding?.preserveNativeModel !== true
      ? { modelProviderId: params.provider, modelId: params.modelId }
      : {}),
    trigger: params.trigger,
    inputProvenance: params.inputProvenance,
    requesterDeviceId: params.approvalReviewerDeviceId,
    ...buildAgentHookContextChannelFields({
      sessionKey: contextSessionKey,
      messageChannel: params.messageChannel,
      messageProvider: params.messageProvider,
      currentChannelId: hookChannelId,
      messageTo: params.messageTo,
      senderId: params.senderId,
      agentAccountId: params.agentAccountId,
    }),
    channelContext: params.channelContext,
    ...(params.memoryAudience ? { memoryAudience: params.memoryAudience } : {}),
    sandboxed: sandbox?.enabled === true,
    readOnly:
      params.hostCapabilities.readOnly !== false ||
      connection.sessionPermissionPolicy?.mode === "read-only" ||
      connection.appServer.sandbox === "read-only",
    ...hookContextWindowFields,
  };
  const buildActiveContextEngineRuntimeContext = () =>
    buildHarnessContextEngineRuntimeContext({
      attempt: { ...runtimeParams },
      workspaceDir: effectiveWorkspace,
      cwd: effectiveCwd,
      agentDir,
      activeAgentId: sessionAgentId,
      contextEnginePluginId: resolveContextEngineOwnerPluginId(activeContextEngine),
      tokenBudget: effectiveContextTokenBudget,
    });
  if (activeContextEngine) {
    await bootstrapHarnessContextEngine({
      hadSessionFile: hadSessionTranscriptState,
      contextEngine: activeContextEngine,
      ...(runtimeParams.authoredContextTokenCap && effectiveContextTokenBudget
        ? { tokenBudget: effectiveContextTokenBudget }
        : {}),
      sessionId: runtimeParams.sessionId,
      sessionKey: contextSessionKey,
      sessionFile: runtimeParams.sessionFile,
      sessionTarget: params.sessionTarget,
      runtimeContext: buildActiveContextEngineRuntimeContext(),
      transcriptReadFence: params.userTurnTranscriptRecorder?.getAdmissionReceipt(),
      contextEngineHostSupport: CODEX_APP_SERVER_CONTEXT_ENGINE_HOST,
      providerId: effectiveRuntimeProviderId,
      requestedModelId: usesSupervisionConnection ? undefined : params.requestedModelId,
      modelId: effectiveRuntimeModelId,
      fallbackReason: usesSupervisionConnection ? undefined : params.fallbackReason,
      degradedReason: usesSupervisionConnection ? undefined : params.degradedReason,
      runMaintenance: runHarnessContextEngineMaintenance,
      config: params.config,
      warn: (message) => embeddedAgentLog.warn(message),
    });
    historyState.messages = (await readFencedHistory()) ?? historyState.messages;
  }
  historyState.messages.push(...(params.pluginRuntimeRefreshMessages ?? []));
  const workspaceBootstrapContext = await buildCodexWorkspaceBootstrapContext({
    params: runtimeParams,
    agentWorkspaceDeveloperInstructions:
      connection.mutable.startupBinding?.agentWorkspaceDeveloperInstructions,
    resolvedWorkspace: runtimeParams.bootstrapWorkspaceDir ?? resolvedWorkspace,
    executionWorkspace: resolvedWorkspace,
    effectiveWorkspace,
    sessionKey: contextSessionKey,
    sessionAgentId,
    tools: toolBridge.availableSpecs,
    nativeFileTools: runtime.nativeToolSurfaceEnabled
      ? hookContext.readOnly
        ? ["read"]
        : ["read", "apply_patch"]
      : [],
    ringZeroActive:
      isHostScopedAgentToolActive("openclaw") &&
      isSystemAgentOnlyCodexDynamicToolAllowlist(runtimeParams.toolsAllow),
    sandboxed: sandbox?.enabled === true,
  });
  const agentWorkspaceDeveloperInstructions = workspaceBootstrapContext.threadDeveloperInstructions;
  const skillsInstructions = renderCodexSkillsInstructions({
    attempt: runtimeParams,
    skillsPrompt: params.skillsSnapshot?.prompt,
    dynamicTools: toolBridge.availableSpecs,
    remoteWorkspaceRoot: connection.appServer.remoteWorkspaceRoot,
  });
  const refreshableInstructions =
    joinPresentSections(
      skillsInstructions,
      workspaceBootstrapContext.sharedAgentsInstructions,
      workspaceBootstrapContext.sharedPersonaInstructions,
      workspaceBootstrapContext.memoryInstructions,
      workspaceBootstrapContext.sessionProjectGuidance,
    ) || undefined;
  const baseDeveloperInstructions = joinPresentSections(
    buildDeveloperInstructions(runtimeParams, {
      omitConversationTurnContext: true,
      dynamicTools: toolBridge.specs,
      nativeCodeModeEnabled: runtime.nativeToolSurfaceEnabled && !attemptTools.directToolEndpoint,
      nativeCodeModeOnlyEnabled:
        runtime.nativeToolSurfaceEnabled && connection.appServer.codeModeOnly,
    }),
    agentWorkspaceDeveloperInstructions,
  );
  const startupBinding = connection.mutable.startupBinding;
  const openClawBaseInstructions = resolveCodexOpenClawBaseInstructions(runtimeParams, {
    preparedRuntimePrompt,
    config: attemptTools.directToolEndpoint ? CODEX_DIRECT_TOOL_ENDPOINT_THREAD_CONFIG : undefined,
    dynamicTools: toolBridge.specs,
    nativeCodeModeEnabled: runtime.nativeToolSurfaceEnabled,
    nativeModelProvider:
      startupBinding?.connectionScope === "supervision" ? startupBinding.modelProvider : undefined,
  });
  const watchedSessionsContext = await prepareCodexWatchedSessionsContext({
    attempt: runtimeParams,
    dynamicTools: toolBridge.availableSpecs,
    sessionKey: contextSessionKey,
    sandboxed: sandbox?.enabled === true,
    assertCurrent: () => {
      connection.runAbortController.signal.throwIfAborted();
      connection.assertCurrent();
    },
  });
  const buildOpenClawPromptContext = (includeWorkspaceReferences: boolean) =>
    buildCodexOpenClawPromptContext({
      params: runtimeParams,
      workspacePromptContext: includeWorkspaceReferences
        ? workspaceBootstrapContext.promptContext
        : undefined,
      watchedSessionsContext,
    });
  const promptState: {
    promptText: string;
    promptContextRange: CodexProjectedContextRange | undefined;
    developerInstructions: string;
    contextEngineProjection: CodexContextEngineThreadBootstrapProjection | undefined;
    historyBootstrapItems:
      | JsonValue[]
      | ((assertCurrent: () => void) => Promise<JsonValue[]>)
      | undefined;
    historyDeltaItems: JsonValue[] | undefined;
    noEngineContinuityProjectionApplied: boolean;
  } = {
    promptText: params.prompt,
    promptContextRange: undefined,
    developerInstructions: baseDeveloperInstructions,
    contextEngineProjection: undefined,
    historyBootstrapItems: undefined,
    historyDeltaItems: undefined,
    noEngineContinuityProjectionApplied: false,
  };
  const codexContextProjectionMaxChars = resolveCodexContextEngineProjectionMaxChars({
    contextTokenBudget: effectiveContextTokenBudget,
  });
  const codexContinuityProjectionMaxChars = resolveCodexContinuityProjectionMaxChars({
    contextTokenBudget: effectiveContextTokenBudget,
    calibration: connection.mutable.continuityCalibration,
  });
  return {
    runtime,
    attemptTools,
    activeTranscriptTarget,
    historyState,
    readCompleteHistory,
    hookContext,
    hookContextWindowFields,
    hookRunner,
    buildActiveContextEngineRuntimeContext,
    workspaceBootstrapContext,
    agentWorkspaceDeveloperInstructions,
    baseDeveloperInstructions,
    openClawBaseInstructions,
    buildOpenClawPromptContext,
    skillsInstructions,
    refreshableInstructions,
    promptState,
    codexContextProjectionMaxChars,
    codexContinuityProjectionMaxChars,
  };
}

export type CodexAttemptContext = Awaited<ReturnType<typeof prepareCodexAttemptContext>>;
