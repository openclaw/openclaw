import {
  embeddedAgentLog,
  hasBeforeToolCallPolicy,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveCodexAppServerForModelProvider } from "./app-server-policy.js";
import { startCodexAttemptThread } from "./attempt-startup.js";
import { joinPresentSections } from "./developer-instruction-sections.js";
import { listAllCodexAppServerModels } from "./models.js";
import { flattenCodexDynamicToolFunctions } from "./protocol.js";
import { createCodexRemoteWorkspaceFileReader } from "./remote-workspace-media.js";
import type { CodexAppServerScopedRequest } from "./request.js";
import {
  emitCodexAppServerEvent,
  withCodexAppServerFastModeServiceTier,
} from "./run-attempt-lifecycle.js";
import type { CodexAttemptResources } from "./run-attempt-resources.js";
import { CodexThreadPolicyHandoffError } from "./thread-policy.js";

export async function startCodexAttemptRuntime(resources: CodexAttemptResources) {
  const {
    prompt,
    state: preparingState,
    trajectoryRecorder,
    startupTimeoutMs,
    buildNativeHookRelayFinalConfigPatch,
  } = resources;
  const {
    context,
    turnState,
    rebuildCodexTurnPromptTextFromCurrentProjection,
    applyNoContextEngineContinuityProjection,
  } = prompt;
  const { runtime, attemptTools, promptState } = context;
  const {
    connection,
    runtimeParams,
    clientOptions,
    startupAuthAccountCacheKey,
    startupEnvApiKeyCacheKey,
    bundleMcpThreadConfig,
    nativeToolSurfaceEnabled,
    nativeProviderWebSearchSupport,
    effectiveRuntimeModelId,
    sandboxExecServerEnabled,
  } = runtime;
  const { toolBridge, toolState } = attemptTools;
  const developerInstructions = joinPresentSections(
    turnState.promptBuild.threadDeveloperInstructions ??
      turnState.promptBuild.developerInstructions,
    attemptTools.configuredMcp?.diagnosticNotice,
  );
  const {
    params,
    attemptClientFactory,
    callerOwnedAttemptClient,
    bindingStore,
    appServer,
    pluginConfig,
    computerUseConfig,
    runtimeArtifactRequest,
    agentDir,
    sessionAgentId,
    effectiveWorkspace,
    effectiveCwd,
    sandbox,
    runAbortController,
    usesSupervisionConnection,
    resolveReviewerPolicyContext,
    resolveRuntimeOptionsForCurrentBinding,
    startupAuthProfileId,
  } = connection;
  let pluginAppServer = withCodexAppServerFastModeServiceTier(appServer, runtimeParams);
  try {
    void emitCodexAppServerEvent(params, {
      stream: "codex_app_server.lifecycle",
      data: { phase: "startup" },
    });
    const startupResult = await startCodexAttemptThread({
      assertCurrent: () => {
        connection.assertCurrent();
        runtime.nativeExecutionPolicy.source?.();
      },
      assertCurrentAsync: runtime.nativeExecutionPolicy.assertCurrent,
      nativeExecutionPolicy: runtime.nativeExecutionPolicy.policy,
      authority: connection.authority,
      attemptClientFactory,
      callerOwnedAttemptClient,
      bindingStore,
      runtime: connection.options.runtime,
      preparedRuntimePrompt: runtime.preparedRuntimePrompt,
      appServer: pluginAppServer,
      pluginConfig,
      computerUseConfig,
      clientOptions,
      ...(runtimeArtifactRequest ? { runtimeArtifactRequest } : {}),
      startupAuthAccountCacheKey,
      startupEnvApiKeyCacheKey,
      agentDir,
      config: params.config,
      shellEnvironment: connection.shellEnvironment,
      shellPathPrepend: connection.shellPathPrepend,
      shellGitConfigParameters: connection.shellGitConfigParameters,
      disableLoginShell: connection.disableLoginShell,
      buildAttemptParams: () => ({ ...runtimeParams }),
      ...(effectiveRuntimeModelId !== runtimeParams.modelId
        ? { runtimeModelId: effectiveRuntimeModelId }
        : {}),
      sessionAgentId,
      effectiveWorkspace,
      effectiveCwd,
      dynamicTools: toolBridge.specs,
      askUserAvailable: toolBridge.callableTools.some((tool) => tool.name === "ask_user"),
      persistentWebSearchAllowed: toolState.persistentWebSearchAllowed,
      webSearchAllowed: toolState.webSearchAllowed,
      developerInstructions,
      onDeveloperInstructions: prompt.setThreadDeveloperInstructions,
      systemPromptReplaced: turnState.promptBuild.systemPromptReplaced,
      refreshableInstructions: context.refreshableInstructions,
      turnRefreshableInstructions: turnState.promptBuild.turnDeveloperInstructions,
      agentWorkspaceDeveloperInstructions: context.agentWorkspaceDeveloperInstructions,
      buildFinalConfigPatch: buildNativeHookRelayFinalConfigPatch,
      nativeModelAdmission: resources.nativeModelAdmission,
      nativeHookRelayRequired:
        params.requireWorkspaceOnly !== true &&
        ((nativeToolSurfaceEnabled &&
          params.pluginHarnessToolPolicyRestricted !== true &&
          (resources.nativeProcessAuthority?.requiresProcessAdmission ||
            resources.nativeModelAdmission === "required")) ||
          (connection.options.nativeHookRelay?.enabled !== false &&
            params.pluginHarnessToolPolicyRestricted !== true &&
            connection.nativeHookRelayEvents.includes("pre_tool_use") &&
            hasBeforeToolCallPolicy())),
      bundleMcpThreadConfig,
      configuredMcpDynamicSurface: attemptTools.configuredMcp !== undefined,
      configuredMcpOwnershipVersion: attemptTools.configuredMcpOwnershipVersion,
      nativeToolSurfaceEnabled,
      directToolEndpoint: attemptTools.directToolEndpoint,
      nativeProviderWebSearchSupport,
      sandboxExecServerEnabled,
      sandbox,
      contextEngineProjection: promptState.contextEngineProjection,
      historyBootstrapItems: promptState.historyBootstrapItems,
      historyDeltaItems: promptState.historyDeltaItems,
      historyDeltaCoveredThrough: promptState.historyDeltaCoveredThrough,
      startupTimeoutMs,
      signal: runAbortController.signal,
      onStartupTimeout: () => runAbortController.abort("codex_startup_timeout"),
      onExecutionDisconnect: (error) => {
        preparingState.executionDisconnectError = error;
        embeddedAgentLog.warn(error.message);
        runAbortController.abort("client_closed");
      },
      spawnedBy: params.spawnedBy,
    });
    // Keep cleanup and the active turn on the same state object.
    const state = Object.assign(preparingState, {
      client: startupResult.client,
      thread: startupResult.thread,
      turnRouter: startupResult.turnRouter,
    });
    state.runtimeArtifact = startupResult.runtimeArtifact;
    state.turnRoute = startupResult.turnRoute;
    // Adopt cleanup ownership before any fallible validation of the started thread.
    state.sandboxExecEnvironment = startupResult.sandboxEnvironment;
    state.releaseSharedClientLease = startupResult.releaseSharedClientLease;
    state.restartContextEngineCodexThread = startupResult.restartContextEngineCodexThread;
    const thread = state.thread;
    let pageTarget: Promise<number> | undefined;
    toolState.getToolResultMaxBytes = () =>
      thread.preparedToolResultMaxBytes ??
      (pageTarget ??= listAllCodexAppServerModels({
        includeHidden: true,
        request: <T>({ method, requestParams }: Parameters<CodexAppServerScopedRequest>[0]) =>
          state.client.request<T>(method, requestParams, {
            signal: runAbortController.signal,
            timeoutMs: 2500,
          }),
      }).then(
        // model/list does not expose truncation_policy. Listed models get a modest initial
        // page; a missing model uses Codex's 10,000-byte fallback (0.172.0 models-manager/src/model_info.rs).
        ({ models }) =>
          models.some((row) => row.model === (thread.model ?? effectiveRuntimeModelId))
            ? 16_000
            : 10_000,
        () => 10_000,
      ));
    prompt.adoptThreadBaseInstructions(state.thread);
    // Capture native authority only after this exact client's managed-policy
    // preflight succeeds; startup retries may have replaced the initial client.
    await attemptTools.captureCronCreatorToolAllowlist();
    pluginAppServer = startupResult.pluginAppServer;
    toolBridge.setRemoteWorkspaceFileReader?.(
      createCodexRemoteWorkspaceFileReader(startupResult.client, connection.authority),
    );
    if (
      usesSupervisionConnection &&
      (state.thread.connectionScope !== "supervision" ||
        state.thread.supervisionSourceThreadId !==
          connection.mutable.startupBinding?.supervisionSourceThreadId)
    ) {
      throw new Error("Codex supervised thread lost its private connection ownership");
    }
    if (state.thread.lifecycle.action === "started" || state.thread.lifecycle.action === "forked") {
      const activePolicy = resolveReviewerPolicyContext(state.thread);
      const activeConfig = await resolveRuntimeOptionsForCurrentBinding(activePolicy);
      connection.assertCurrent();
      const activeAppServer = resolveCodexAppServerForModelProvider({
        appServer: activeConfig,
        provider: activePolicy.modelProvider,
        model: activePolicy.model,
        config: params.config,
        env: process.env,
        agentDir,
      });
      const previousReviewer = pluginAppServer.approvalsReviewer;
      pluginAppServer = {
        ...pluginAppServer,
        approvalsReviewer: activeAppServer.approvalsReviewer,
      };
      if (pluginAppServer.approvalsReviewer !== previousReviewer) {
        embeddedAgentLog.info(
          "codex app-server approval reviewer updated from active thread model provider",
          {
            from: previousReviewer,
            to: pluginAppServer.approvalsReviewer,
            modelProvider: activePolicy.modelProvider,
          },
        );
      }
    }
    state.codexEnvironmentSelection = startupResult.environmentSelection;
    state.codexExecutionCwd = startupResult.executionCwd;
    state.codexSandboxPolicy = startupResult.sandboxPolicy;
    void emitCodexAppServerEvent(params, {
      stream: "codex_app_server.lifecycle",
      data: {
        phase: "thread_ready",
        threadId: state.thread.threadId,
        action: state.thread.lifecycle.action,
        clientId: state.client.getInstanceId(),
      },
    });
    if (
      await applyNoContextEngineContinuityProjection(state.thread.lifecycle.action, state.thread)
    ) {
      await rebuildCodexTurnPromptTextFromCurrentProjection();
    }
    trajectoryRecorder?.recordEvent("session.started", {
      sessionFile: params.sessionFile,
      threadId: state.thread.threadId,
      authProfileId: startupAuthProfileId,
      workspaceDir: effectiveWorkspace,
      toolCount: flattenCodexDynamicToolFunctions(toolBridge.specs).length,
    });
    connection.mutable.pluginAppServer = pluginAppServer;
    // Monitor setup still belongs to startup's resource cleanup boundary.
    await resources.registerNativeSubagentMonitor(state);
    return { ...resources, state };
  } catch (error) {
    throw error instanceof CodexThreadPolicyHandoffError
      ? error
      : (preparingState.executionDisconnectError ?? error);
  }
}

export type StartedCodexAttemptResources = Awaited<ReturnType<typeof startCodexAttemptRuntime>>;
