import {
  embeddedAgentLog,
  isHostScopedAgentToolActive,
  materializeRequesterScopedMcpToolsForHarnessRun,
  type AgentMessage,
  type EmbeddedRunAttemptParams,
  type ExecApprovalDecision,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { applyEmbeddedToolGrant } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import {
  resolveCodexRecordingReader,
  captureFinalCodexCronCreatorToolAllowlist,
  formatMcpCodexApprovalRemedy,
  materializeStaticMcpToolsForHarnessRun,
} from "openclaw/plugin-sdk/codex-mcp-projection";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/session-key-runtime";
import { formatStageTimings } from "openclaw/plugin-sdk/time-runtime";
import { isCodexAppServerStartupError } from "./attempt-timeouts.js";
import { codexPreparedInferenceAuthKind } from "./auth-types.js";
import { isCodexAppServerBrokenPipeError } from "./client-diagnostics.js";
import type { CodexComputerContextEpoch } from "./computer-context.js";
import {
  type ManagedComputerDeclaration,
  registerCodexComputerTool,
} from "./computer-tool-catalog.js";
import { resolveCodexPluginsPolicy, shouldAutoApproveCodexAppServerApprovals } from "./config.js";
import { finalizeCodexToolAvailability } from "./dynamic-tool-availability.js";
import {
  buildDynamicTools,
  resolveCodexMessageToolProvider,
  resolveCodexAppServerExecutionCwd,
  shouldRequireCodexSandboxExecServerEnvironment,
  shouldWarnCodexDynamicToolBuildStageSummary,
} from "./dynamic-tool-build.js";
import { createCodexDynamicToolSpecs, projectCodexDynamicTools } from "./dynamic-tool-catalog.js";
import { resolveGatewayOnlySkillDirs } from "./dynamic-tool-content.js";
import {
  resolveCodexDynamicToolsLoading,
  resolveCodexDynamicToolsLoadingForRuntime,
} from "./dynamic-tool-profile.js";
import {
  createCodexDynamicToolBridge,
  projectCodexExecutableDynamicTools,
} from "./dynamic-tools.js";
import { filterCodexDynamicTools } from "./filter-dynamic-tools.js";
import { buildCodexHookRequester } from "./hook-requester.js";
import { deferCodexMcpTools } from "./mcp-tool-search.js";
import type {
  NativePendingChild,
  CaptureNativeWaitDecisions,
} from "./native-subagent-monitor-types.js";
import {
  createCodexCatalogClientHandoff,
  hasCodexNativeToolCatalog,
  loadCodexAttemptNativeToolCatalog,
} from "./native-tool-catalog.js";
import { CodexCompactionPlanState } from "./plan-compaction-state.js";
import { requestPluginApprovalOutcome } from "./plugin-approval-roundtrip.js";
import { flattenCodexDynamicToolFunctions } from "./protocol.js";
import { usesCodexDirectToolEndpoint } from "./provider-capabilities.js";
import { createReadAudioStore } from "./read-audio.js";
import type { CodexAppServerScopedRequest } from "./request.js";
import { isCodexResponsesOAuth } from "./responses-oauth.js";
import { CodexAppServerScopedRequestRejectedError } from "./rpc-error.js";
import { emitCodexAppServerEvent, runCodexCleanupStep } from "./run-attempt-lifecycle.js";
import type { CodexAttemptRuntime } from "./run-attempt-runtime.js";
import { resolveCodexDynamicToolDirectNames } from "./run-attempt-tools.js";
import {
  buildScheduledCodexAppServerConnectionIdentity,
  captureScheduledCodexAppAuthority,
  resolveScheduledCodexAppCreatorCaptureDecision,
} from "./scheduled-app-authority.js";
import { releaseCodexProbeClient } from "./shared-client.js";
import { codexDynamicToolsFingerprint } from "./thread-fingerprints.js";
import { resolveCodexAppServerThreadModelSelection } from "./thread-model-selection.js";
import { isCodexWebSocketOpenFailure } from "./transport-websocket.js";

export async function prepareCodexAttemptTools(runtime: CodexAttemptRuntime) {
  const {
    connection,
    bundleMcpThreadConfig,
    bundleManifestRegistry,
    runtimeParams,
    effectiveRuntimeModelId,
    nativeToolSurfaceEnabled,
    hostedWebSearchSurfaceEnabled,
    nativeProviderWebSearchSupport,
    hookChannelId,
    codexMcpToolOverrides,
    authenticatedScheduledMode,
    configuredMcpSurface,
    canResolveScheduledConfiguredMcpCreatorAuthority,
    clientOptions,
  } = runtime;
  const {
    params,
    preDynamicStartupStages,
    mutable,
    resolvedWorkspace,
    effectiveWorkspace,
    effectiveCwd,
    sandboxSessionKey,
    contextSessionKey,
    sandbox,
    sessionPermissionPolicy,
    runAbortController,
    sessionAgentId,
    policyAgentId,
    pluginConfig,
    profilerEnabled,
    agentDir,
  } = connection;
  const preDynamicSummary = preDynamicStartupStages.snapshot();
  if (shouldWarnCodexDynamicToolBuildStageSummary(preDynamicSummary, profilerEnabled)) {
    embeddedAgentLog.warn(
      `codex app-server pre-dynamic startup timings runId=${params.runId} sessionId=${params.sessionId} totalMs=${preDynamicSummary.totalMs} stages=${formatStageTimings(preDynamicSummary.stages)}`,
      {
        runId: params.runId,
        sessionId: params.sessionId,
        totalMs: preDynamicSummary.totalMs,
        stages: preDynamicSummary.stages,
        hasStartupBinding: Boolean(mutable.startupBinding?.threadId),
        bundleMcpDiagnosticCount: bundleMcpThreadConfig.diagnostics.length,
        nativeToolSurfaceEnabled,
      },
    );
  }
  const toolState: {
    captureNativeWaitDecisions?: CaptureNativeWaitDecisions;
    consumedUserMessages: AgentMessage[];
    getToolResultMaxBytes?: () => number | Promise<number>;
    yieldDetected: boolean;
    yieldMessage?: string;
    yieldAcknowledgment?: string;
    persistentWebSearchAllowed?: boolean;
    webSearchAllowed: boolean;
  } = {
    consumedUserMessages: [],
    yieldDetected: false,
    yieldAcknowledgment: undefined,
    persistentWebSearchAllowed: undefined,
    webSearchAllowed: false,
  };
  const toolOutcomeOrdinals = new Map<string, number>();
  const suppressedDynamicToolOutcomeOrdinals = new Set<number>();
  const onCodexToolOutcome = params.onToolOutcome
    ? (observation: Parameters<NonNullable<typeof params.onToolOutcome>>[0]) => {
        if (
          observation.toolCallOrdinal !== undefined &&
          suppressedDynamicToolOutcomeOrdinals.has(observation.toolCallOrdinal)
        ) {
          return;
        }
        params.onToolOutcome?.(observation);
      }
    : undefined;
  const baseAllocateToolOutcomeOrdinal = params.allocateToolOutcomeOrdinal;
  const allocateCodexToolOutcomeOrdinal = baseAllocateToolOutcomeOrdinal
    ? (toolCallId?: string): number => {
        const reservedOrdinal = toolCallId ? toolOutcomeOrdinals.get(toolCallId) : undefined;
        if (reservedOrdinal !== undefined) {
          return reservedOrdinal;
        }
        const ordinal = baseAllocateToolOutcomeOrdinal(toolCallId);
        if (toolCallId) {
          toolOutcomeOrdinals.set(toolCallId, ordinal);
        }
        return ordinal;
      }
    : undefined;
  const compactionPlanState = new CodexCompactionPlanState();
  const dynamicToolParams = {
    ...runtimeParams,
    onAgentEvent: (event: Parameters<NonNullable<EmbeddedRunAttemptParams["onAgentEvent"]>>[0]) => {
      compactionPlanState.record(event);
      return runtimeParams.onAgentEvent?.(event);
    },
    ...(allocateCodexToolOutcomeOrdinal
      ? { allocateToolOutcomeOrdinal: allocateCodexToolOutcomeOrdinal }
      : {}),
    ...(onCodexToolOutcome ? { onToolOutcome: onCodexToolOutcome } : {}),
  };
  const computerContextEpoch: CodexComputerContextEpoch = { value: 0 };
  const runCleanups: Array<(reason: string) => Promise<void>> = [];
  const cronCreatorToolAllowlist: Array<string | { name: string; pluginId?: string }> = [];
  const cronCreatorToolAllowlistCaptureRef: {
    value?: { version: 1; source: "final-executable-surface" };
  } = {};
  const scheduledAppAuthoritySourceRef: {
    current?: Omit<Parameters<typeof captureScheduledCodexAppAuthority>[0], "auth">;
  } = {};
  const preparedChatgptAuth =
    connection.startupPreparedAuth?.kind === "profile" &&
    connection.startupPreparedAuth.snapshot?.loginParams.type === "chatgptAuthTokens" &&
    connection.startupPreparedAuth.snapshot.chatgptAccountId
      ? {
          kind: "prepared-profile" as const,
          profileId: connection.startupPreparedAuth.profileId,
          accountId: connection.startupPreparedAuth.snapshot.chatgptAccountId,
        }
      : undefined;
  const configuredAppServerAuth =
    !preparedChatgptAuth && connection.appServer.start.transport !== "stdio"
      ? {
          kind: "configured-app-server" as const,
          connectionFingerprint: buildScheduledCodexAppServerConnectionIdentity(
            connection.appServer,
          ),
        }
      : undefined;
  const scheduledCodexAppAuth = preparedChatgptAuth ?? configuredAppServerAuth;
  const appPolicy = resolveCodexPluginsPolicy(pluginConfig);
  const codexAppsMayBeVisible =
    !isCodexResponsesOAuth(connection.startupPreparedAuth) &&
    appPolicy.enabled &&
    (appPolicy.allowAllPlugins || appPolicy.pluginPolicies.some((entry) => entry.enabled));
  const appCreatorCapture = resolveScheduledCodexAppCreatorCaptureDecision({
    appsMayBeVisible: codexAppsMayBeVisible,
    authenticatedScheduledMode,
    usesSupervisionConnection: connection.usesSupervisionConnection,
    homeScope: connection.appServer.start.homeScope,
    hasPreparedAccountIdentity: Boolean(preparedChatgptAuth),
    hasConfiguredAppServerIdentity: Boolean(configuredAppServerAuth),
  });
  const codexAppAuthorityUnavailableReason = appCreatorCapture.unavailableReason;
  const canResolveScheduledCodexAppAuthority = appCreatorCapture.supported;
  const requiresScheduledCodexAppAuthority = appCreatorCapture.required;
  const canResolveAnyScheduledCreatorAuthority =
    canResolveScheduledConfiguredMcpCreatorAuthority || requiresScheduledCodexAppAuthority;
  type CreatorAuthorityResolver = NonNullable<
    Parameters<typeof buildDynamicTools>[0]["resolveCronCreatorToolAuthority"]
  >;
  const creatorAuthorityPromises: Partial<
    Record<"visible" | "all", ReturnType<CreatorAuthorityResolver>>
  > = {};
  let resolveCreatorAuthorityImpl: CreatorAuthorityResolver | undefined;
  const runtimeYieldCompletionClaim: {
    current?: () => boolean | { pendingChildren: NativePendingChild[] };
  } = {};
  const takeRecording = resolveCodexRecordingReader(params.hostCapabilities);
  const localRecordingWorkspace =
    !connection.appServer.remoteWorkspaceRoot || sandbox?.enabled === true;
  if (takeRecording) {
    takeRecording.enabled = localRecordingWorkspace;
  }
  const commonToolParams = {
    localRecordingWorkspace,
    nativeExecutionPolicy: runtime.nativeExecutionPolicy,
    nodeExecAvailability: {},
    params: dynamicToolParams,
    getConsumedUserMessages: () => toolState.consumedUserMessages,
    getToolResultMaxBytes: () => toolState.getToolResultMaxBytes?.() ?? 0,
    resolvedWorkspace,
    effectiveWorkspace,
    effectiveCwd,
    sandboxSessionKey,
    sandbox,
    sessionPermissionPolicy,
    nativeToolSurfaceEnabled,
    hostedWebSearchSurfaceEnabled,
    nativeProviderWebSearchSupport,
    runAbortController,
    sessionAgentId,
    policyAgentId,
    pluginConfig,
    profilerEnabled,
    ...(params.cronCreatorAuthorityUnavailableReason === "queued-local-operator" &&
    bundleMcpThreadConfig.staticServerNames.length > 0
      ? {
          cronCreatorAuthorityUnavailableReason: "queued-local-operator-configured-mcp" as const,
        }
      : {}),
    onYieldDetected: (message: string, acknowledgment: string | undefined) => {
      toolState.yieldDetected = true;
      toolState.yieldMessage = message;
      toolState.yieldAcknowledgment = acknowledgment;
    },
    claimYieldCompletion: () => runtimeYieldCompletionClaim.current?.() ?? false,
    onCodexAppServerEvent: (event: Parameters<typeof emitCodexAppServerEvent>[1]) => {
      void emitCodexAppServerEvent(params, event);
    },
    computerContextEpoch,
    ...(canResolveAnyScheduledCreatorAuthority
      ? {
          resolveCronCreatorToolAuthority: (options?: Parameters<CreatorAuthorityResolver>[0]) => {
            if (!resolveCreatorAuthorityImpl) {
              throw new Error("configured MCP authority resolver was invoked before tool setup");
            }
            options?.signal?.throwIfAborted();
            const scope = options?.toolScope ?? "all";
            const cached = creatorAuthorityPromises[scope];
            if (cached) {
              return cached;
            }
            const pending = resolveCreatorAuthorityImpl(options);
            creatorAuthorityPromises[scope] = pending;
            void pending.catch((error: unknown) => {
              if (
                creatorAuthorityPromises[scope] === pending &&
                options?.signal?.aborted === true &&
                error === options.signal.reason
              ) {
                delete creatorAuthorityPromises[scope];
              }
            });
            return pending;
          },
        }
      : {}),
  };
  let managedComputer: ManagedComputerDeclaration | undefined;
  const handoff =
    connection.callerOwnedAttemptClient &&
    !connection.workerHostedCloud &&
    !hasCodexNativeToolCatalog(mutable.startupBinding)
      ? createCodexCatalogClientHandoff(connection.attemptClientFactory, (cleanup) =>
          runCleanups.push(cleanup),
        )
      : undefined;
  const loadNativeSpecs = () =>
    loadCodexAttemptNativeToolCatalog({
      binding: mutable.startupBinding,
      onManagedComputer:
        !params.disableTools && params.model.input?.includes("image")
          ? (computer) => {
              managedComputer = computer;
            }
          : undefined,
      ephemeral: isIncognitoSessionKey(params.sessionKey),
      authority: connection.authority,
      appServer: connection.appServer,
      agentDir,
      signal: runAbortController.signal,
      acquireClient: () =>
        connection.attemptClientFactory({
          ...runtime.clientOptions,
          requireConfirmedStartupCleanup: Boolean(handoff),
          startOptions: connection.appServer.start,
          agentId: sessionAgentId,
          assertCurrent: () => {
            connection.assertCurrent();
            runtime.nativeExecutionPolicy.source?.();
            connection.assertLegacyCurrent();
          },
        }),
      releaseClient:
        handoff?.retain ??
        ((client) =>
          releaseCodexProbeClient(
            client,
            connection.attemptClientFactory,
            connection.callerOwnedAttemptClient,
          )),
      assertCurrent: () => {
        runAbortController.signal.throwIfAborted();
        connection.assertCurrent();
      },
    });
  let requireExplicitMessageTarget: boolean | undefined;
  let configuredMcp: Awaited<ReturnType<typeof materializeStaticMcpToolsForHarnessRun>> | undefined;
  let scopedMcpTools: Awaited<ReturnType<typeof materializeRequesterScopedMcpToolsForHarnessRun>>;
  let toolDisposal: Promise<void> | undefined;
  const disposeTools = (reason: string): Promise<void> =>
    (toolDisposal ??= (async () => {
      runtimeYieldCompletionClaim.current = undefined;
      toolState.getToolResultMaxBytes = undefined;
      await runCodexCleanupStep(params, "codex-dynamic-tool-cleanup", async () => {
        const settled = await Promise.allSettled(
          runCleanups.splice(0).map(async (cleanup) => await cleanup(reason)),
        );
        const errors = settled.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
        if (errors.length) {
          throw new AggregateError(errors, "Codex tool cleanup failed");
        }
      });
      for (const [step, materialized] of [
        ["codex-scoped-mcp-dispose", scopedMcpTools],
        ["codex-configured-mcp-dispose", configuredMcp],
      ] as const) {
        await runCodexCleanupStep(params, step, async () => materialized?.dispose());
      }
    })());
  try {
    const nativeSpecs = await loadNativeSpecs();
    const tools = await buildDynamicTools({
      ...commonToolParams,
      registerRunCleanup: (cleanup) => runCleanups.push(cleanup),
      onMessageToolTargetResolved: (required) => {
        requireExplicitMessageTarget = required;
      },
      cronCreatorToolAllowlistRef: cronCreatorToolAllowlist,
      cronCreatorToolAllowlistCaptureRef,
      onPersistentWebSearchPolicyResolved: (allowed) => {
        toolState.persistentWebSearchAllowed = allowed;
      },
      onWebSearchPolicyResolved: (allowed) => {
        toolState.webSearchAllowed = allowed;
      },
    });
    const registeredTools = nativeSpecs
      ? []
      : registerCodexComputerTool(
          tools,
          await buildDynamicTools({
            ...commonToolParams,
            ignoreDisableMessageTool: true,
            ignoreRuntimePlan: true,
          }),
        );
    const policyContext = {
      config: params.config,
      sessionKey: sandboxSessionKey,
      runSessionKey:
        params.sessionKey && params.sessionKey !== sandboxSessionKey
          ? params.sessionKey
          : undefined,
      sessionId: params.sessionId,
      runId: params.runId,
      agentId: policyAgentId,
      agentDir,
      agentAccountId: params.agentAccountId,
      messageProvider: params.messageProvider ?? params.messageChannel,
      messageChannel: params.messageChannel,
      chatType: params.chatType,
      messageTo: params.messageTo,
      messageThreadId: params.messageThreadId,
      currentChannelId: params.currentChannelId,
      currentMessagingTarget: params.currentMessagingTarget,
      currentThreadTs: params.currentThreadTs,
      currentMessageId: params.currentMessageId,
      groupId: params.groupId,
      groupChannel: params.groupChannel,
      groupSpace: params.groupSpace,
      memberRoleIds: params.memberRoleIds,
      spawnedBy: params.spawnedBy,
      senderId: params.senderId,
      senderName: params.senderName,
      senderUsername: params.senderUsername,
      senderE164: params.senderE164,
      senderIsOwner: params.senderIsOwner,
      modelProvider: params.provider,
      modelId: params.modelId,
      modelAuthProfileId: params.authProfileId,
      modelApi: params.model.api,
      modelContextWindowTokens: params.model.contextWindow,
      modelHasVision: params.model.input?.includes("image") ?? false,
      workspaceDir: effectiveWorkspace,
      cwd: effectiveCwd ?? effectiveWorkspace,
      sandboxToolPolicy: sandbox?.tools,
      conversationToolPolicy: params.conversationToolPolicy,
      requesterOrigin: params.requesterOrigin,
      operatorProfileId: params.operatorProfileId,
      conversationId: params.conversationId,
      inputProvenance: params.inputProvenance,
      trustedInternalHandoff: params.trustedInternalHandoff,
      scheduledToolPolicy: params.scheduledToolPolicy,
    };
    const reservedToolNames = [
      ...tools.map((tool) => tool.name),
      ...registeredTools.map((tool) => tool.name),
    ];
    const turnSourceChannel = params.messageChannel ?? params.messageProvider;
    const turnSourceTo = params.currentMessagingTarget ?? params.currentChannelId;
    const requester = buildCodexHookRequester(params);
    type HarnessMcpInteractiveApproval = NonNullable<
      Parameters<
        typeof materializeRequesterScopedMcpToolsForHarnessRun
      >[0]["requestInteractiveCodexApproval"]
    >;
    const requestInteractiveMcpApproval = async (
      approval: Parameters<HarnessMcpInteractiveApproval>[0],
      allowedDecisions: ExecApprovalDecision[],
    ) => {
      const outcome = await requestPluginApprovalOutcome({
        hostCapabilities: params.hostCapabilities,
        signal: approval.signal,
        title: `Run MCP tool ${approval.serverName}/${approval.toolName}`,
        description: `Codex approval mode "${approval.mode}" requires an operator decision before this MCP tool runs. ${formatMcpCodexApprovalRemedy(approval.serverName)}`,
        allowedDecisions,
        toolName: approval.safeToolName,
        toolCallId: approval.toolCallId,
        mcpTool: { server: approval.serverName, tool: approval.toolName },
        isMcpToolApprovalActive: approval.isActive,
      });
      if (outcome !== "approved-once" && outcome !== "approved-session") {
        throw new Error(
          `${approval.serverName}/${approval.toolName}: interactive Codex approval (${approval.mode}) was not granted: ${outcome}`,
        );
      }
    };
    const mcpOptions = {
      workspaceDir: effectiveWorkspace,
      agentDir: policyContext.agentDir,
      cfg: params.config,
      manifestRegistry: bundleManifestRegistry,
      metadata: params.preparedModelRuntime?.metadataSnapshot,
      toolsAllow: params.exactToolGrant?.allow ?? params.toolsAllow,
      toolOverrides: codexMcpToolOverrides,
      autoApproveCodexAppServerApprovals: shouldAutoApproveCodexAppServerApprovals(
        connection.appServer,
      ),
      policyContext,
      warn: (message: string) => embeddedAgentLog.warn(message),
    };
    configuredMcp =
      params.requireWorkspaceOnly !== true && configuredMcpSurface
        ? await materializeStaticMcpToolsForHarnessRun({
            ...mcpOptions,
            storeAdmission: params.hostCapabilities,
            sessionId: params.sessionId,
            sessionKey: params.sessionKey,
            agentId: sessionAgentId,
            reservedToolNames,
            projectedMcpServers: bundleMcpThreadConfig.configPatch?.mcp_servers,
            ...(configuredMcpSurface === "transient"
              ? {
                  requestInteractiveCodexApproval: (approval) =>
                    requestInteractiveMcpApproval(
                      approval,
                      approval.mode === "prompt"
                        ? ["allow-once", "deny"]
                        : ["allow-once", "allow-always", "deny"],
                    ),
                }
              : {}),
          })
        : undefined;
    scopedMcpTools =
      authenticatedScheduledMode || params.requireWorkspaceOnly === true
        ? undefined
        : await materializeRequesterScopedMcpToolsForHarnessRun({
            ...mcpOptions,
            storeAdmission: params.hostCapabilities,
            sessionId: params.sessionId,
            sessionKey: params.sessionKey,
            requestInteractiveCodexApproval: (approval) =>
              requestInteractiveMcpApproval(approval, ["allow-once", "deny"]),
            requesterSenderId: params.senderId,
            agentAccountId: params.agentAccountId,
            messageChannel: params.messageChannel ?? params.messageProvider,
            reservedToolNames: [
              ...reservedToolNames,
              ...(configuredMcp?.tools.map((tool) => tool.name) ?? []),
            ],
          });
    const scopedExecutable = filterCodexDynamicTools(
      applyEmbeddedToolGrant(
        [...(configuredMcp?.tools ?? []), ...(scopedMcpTools?.tools ?? [])],
        params.exactToolGrant,
      ),
      pluginConfig,
    );
    const scopedAdvertised = filterCodexDynamicTools(
      applyEmbeddedToolGrant(
        [...(configuredMcp?.tools ?? []), ...(scopedMcpTools?.advertisedTools ?? [])],
        params.exactToolGrant,
      ),
      pluginConfig,
    );
    const hookContext = {
      agentId: sessionAgentId,
      config: params.config,
      contextWindowTokens: params.contextTokenBudget ?? params.model.contextWindow,
      workspaceDir: effectiveWorkspace,
      remoteWorkspaceRoot: connection.appServer.remoteWorkspaceRoot,
      gatewayOnlySkillDirs: resolveGatewayOnlySkillDirs(
        [
          ...(runtimeParams.skillsSnapshot?.resolvedSkills ?? []),
          ...(runtimeParams.skillsSnapshot?.discoverySkills ?? []),
        ],
        connection.appServer.remoteWorkspaceRoot,
      ),
      remoteWorkspaceRequestTimeoutMs: connection.appServer.requestTimeoutMs,
      sessionId: params.sessionId,
      sessionKey: contextSessionKey,
      runId: params.runId,
      channelId: hookChannelId,
      currentChannelProvider: resolveCodexMessageToolProvider(params),
      currentChannelId: params.currentChannelId,
      currentMessagingTarget: params.currentMessagingTarget,
      currentMessageId: params.currentMessageId,
      currentThreadId: params.currentThreadTs,
      replyToMode: params.replyToMode,
      hasRepliedRef: params.hasRepliedRef,
      sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
      messageToolFinalByDefault: params.messageToolFinalByDefault,
      onToolOutcome: onCodexToolOutcome,
      allocateToolOutcomeOrdinal: allocateCodexToolOutcomeOrdinal,
      trigger: params.trigger,
      approvalReviewerDeviceId: params.approvalReviewerDeviceId,
      ...(requester ? { requester } : {}),
      ...(turnSourceChannel ? { turnSourceChannel } : {}),
      ...(turnSourceTo ? { turnSourceTo } : {}),
      ...(params.agentAccountId ? { turnSourceAccountId: params.agentAccountId } : {}),
      ...(params.currentThreadTs !== undefined
        ? { turnSourceThreadId: params.currentThreadTs }
        : {}),
    };
    const toolSearch =
      !nativeToolSurfaceEnabled &&
      !nativeSpecs &&
      !params.exactToolGrant &&
      configuredMcp?.allowsToolSearch !== false &&
      scopedMcpTools?.allowsToolSearch !== false &&
      resolveCodexDynamicToolsLoading(pluginConfig) === "searchable"
        ? await deferCodexMcpTools({
            params,
            tools: scopedExecutable,
            excluded: pluginConfig.codexDynamicToolsExclude,
            matchesSavedDirectCatalog: () => {
              const binding = mutable.startupBinding;
              if (!binding?.restrictedThreadConfigFingerprint || !binding.dynamicToolsFingerprint) {
                return false;
              }
              const direct = [...registeredTools, ...scopedAdvertised];
              const projected = projectCodexDynamicTools(direct, { config: params.config });
              const specs = createCodexDynamicToolSpecs({
                entries: finalizeCodexToolAvailability(projected.tools).tools,
                loading: "direct",
                functionToolsOnly: isCodexResponsesOAuth(connection.startupPreparedAuth),
                directToolNames: resolveCodexDynamicToolDirectNames(
                  params,
                  direct,
                  isHostScopedAgentToolActive("openclaw"),
                ),
              });
              return codexDynamicToolsFingerprint(specs) === binding.dynamicToolsFingerprint;
            },
            modelId: effectiveRuntimeModelId,
            agentId: sessionAgentId,
            cwd: effectiveCwd ?? effectiveWorkspace,
            signal: runAbortController.signal,
            hookContext,
          })
        : undefined;
    if (toolSearch) {
      runCleanups.push(async () => toolSearch.cleanup());
    }
    const deferredMcpNames = new Set(toolSearch?.deferred.map((tool) => tool.name));
    const withScopedMcp = (base: typeof tools, mcp: typeof tools) => [
      ...base,
      ...(toolSearch?.controls ?? []),
      ...mcp.filter((tool) => !deferredMcpNames.has(tool.name)),
    ];
    const toolsWithScopedMcp = withScopedMcp(tools, scopedExecutable);
    const registeredWithScopedMcp = withScopedMcp(registeredTools, scopedAdvertised);
    const endpoints = pluginConfig.appServer?.directToolEndpoints;
    let directToolEndpoint = false;
    if (
      endpoints?.length &&
      nativeToolSurfaceEnabled &&
      !connection.appServer.codeModeOnly &&
      !connection.usesSupervisionConnection &&
      !isCodexResponsesOAuth(connection.startupPreparedAuth) &&
      !flattenCodexDynamicToolFunctions(nativeSpecs).some((tool) => tool.deferLoading)
    ) {
      const { modelProvider } = await resolveCodexAppServerThreadModelSelection({
        ...runtimeParams,
        model: effectiveRuntimeModelId,
        homeScope: connection.appServer.start.homeScope,
        binding: mutable.startupBinding,
      });
      const client = await connection
        .attemptClientFactory({
          ...clientOptions,
          assertCurrent: connection.assertCurrent,
          agentId: sessionAgentId,
        })
        .catch((error: unknown) => {
          runAbortController.signal.throwIfAborted();
          if (
            !(error instanceof CodexAppServerScopedRequestRejectedError) &&
            (isCodexAppServerStartupError(error, "timed_out") ||
              isCodexWebSocketOpenFailure(error) ||
              isCodexAppServerBrokenPipeError(error))
          ) {
            return undefined;
          }
          throw error;
        });
      if (client) {
        try {
          const inSandboxEnvironment = shouldRequireCodexSandboxExecServerEnvironment({
            sandbox,
            nativeToolSurfaceEnabled,
            sandboxExecServerEnabled: runtime.sandboxExecServerEnabled,
            pluginConfig,
          });
          const cwd = resolveCodexAppServerExecutionCwd({
            effectiveCwd,
            localWorkspaceRoot: effectiveWorkspace,
            remoteWorkspaceRoot: connection.appServer.remoteWorkspaceRoot,
            nativeToolSurfaceEnabled,
            environment:
              inSandboxEnvironment && sandbox ? { cwd: sandbox.containerWorkdir } : undefined,
          });
          directToolEndpoint = await usesCodexDirectToolEndpoint({
            endpoints,
            modelProvider,
            preparedAuthKind: codexPreparedInferenceAuthKind(connection.startupPreparedAuth),
            cwd,
            request: <T>({ method, requestParams }: Parameters<CodexAppServerScopedRequest>[0]) =>
              client.request<T>(method, requestParams, {
                timeoutMs: Math.min(connection.appServer.requestTimeoutMs, 2500),
                signal: runAbortController.signal,
              }),
          });
        } finally {
          await releaseCodexProbeClient(
            client,
            connection.attemptClientFactory,
            connection.callerOwnedAttemptClient,
          );
        }
      }
    }
    const toolBridge = createCodexDynamicToolBridge({
      readAudio: takeRecording?.enabled ? createReadAudioStore(takeRecording) : undefined,
      assertCurrentAsync: runtime.nativeExecutionPolicy.assertCurrent,
      tools: toolsWithScopedMcp,
      registeredTools: registeredWithScopedMcp,
      registeredSpecs: nativeSpecs,
      managedComputer,
      requireExactRegisteredDefinitions:
        nativeSpecs !== undefined && !hasCodexNativeToolCatalog(mutable.startupBinding),
      signal: runAbortController.signal,
      computerContextEpoch,
      functionToolsOnly: isCodexResponsesOAuth(connection.startupPreparedAuth),
      loading:
        directToolEndpoint || isCodexResponsesOAuth(connection.startupPreparedAuth)
          ? "direct"
          : resolveCodexDynamicToolsLoadingForRuntime(pluginConfig, effectiveRuntimeModelId, {
              connectionClass: connection.appServer.connectionClass,
              nativeToolSurfaceEnabled,
            }),
      directToolNames: resolveCodexDynamicToolDirectNames(
        params,
        registeredWithScopedMcp,
        isHostScopedAgentToolActive("openclaw"),
      ),
      hookContext,
    });
    const chatOnlyToolNames = new Set(configuredMcp?.interactiveToolNames);
    for (const tool of scopedMcpTools?.tools ?? []) {
      chatOnlyToolNames.add(tool.name);
    }
    const hiddenCreatorToolNames = new Set(chatOnlyToolNames);
    for (const tool of toolSearch?.controls ?? []) {
      hiddenCreatorToolNames.add(tool.name);
    }
    const creatorTools = [
      ...toolBridge.availableTools.filter((tool) => !hiddenCreatorToolNames.has(tool.name)),
      ...(toolSearch
        ? projectCodexExecutableDynamicTools({
            tools: toolSearch.deferred.filter((tool) => !chatOnlyToolNames.has(tool.name)),
            hookContext,
          }).availableTools
        : []),
    ];
    const captureCronCreatorToolAllowlist = async () => {
      await captureFinalCodexCronCreatorToolAllowlist(
        cronCreatorToolAllowlist,
        cronCreatorToolAllowlistCaptureRef,
        creatorTools,
        { nativeToolSurfaceEnabled },
      );
      if (
        requiresScheduledCodexAppAuthority ||
        (!authenticatedScheduledMode && bundleMcpThreadConfig.staticServerNames.length > 0)
      ) {
        delete cronCreatorToolAllowlistCaptureRef.value;
      }
    };
    if (canResolveAnyScheduledCreatorAuthority) {
      resolveCreatorAuthorityImpl = async (options) => {
        options?.signal?.throwIfAborted();
        if (codexAppAuthorityUnavailableReason) {
          throw new Error(codexAppAuthorityUnavailableReason);
        }
        const appSource = scheduledAppAuthoritySourceRef.current;
        const runtimeAuthority =
          canResolveScheduledCodexAppAuthority && scheduledCodexAppAuth
            ? appSource
              ? await captureScheduledCodexAppAuthority({
                  ...appSource,
                  auth: scheduledCodexAppAuth,
                  signal: options?.signal,
                })
              : (() => {
                  throw new Error(
                    "Codex app authority is unavailable before the exact creator thread is active. Retry this automation mutation from the current owner turn.",
                  );
                })()
            : undefined;
        let materialized:
          | Awaited<ReturnType<typeof materializeStaticMcpToolsForHarnessRun>>
          | undefined;
        try {
          if (
            canResolveScheduledConfiguredMcpCreatorAuthority &&
            options?.toolScope !== "visible"
          ) {
            try {
              materialized = await materializeStaticMcpToolsForHarnessRun({
                ...mcpOptions,
                sessionId: `cron-authority:${params.runId}`,
                agentId: sessionAgentId,
                reservedToolNames: configuredMcp
                  ? reservedToolNames
                  : toolBridge.availableTools.map((tool) => tool.name),
                projectedMcpServers: bundleMcpThreadConfig.configPatch?.mcp_servers,
                retireSessionRuntimeAfterDispose: true,
              });
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              throw new Error(
                `Configured MCP discovery failed while resolving inherited automation authority: ${detail}. Retry after the server is available, or provide an explicit finite toolsAllow list containing only currently visible tools; no automation changes were saved.`,
                { cause: error },
              );
            }
          }
          options?.signal?.throwIfAborted();
          if (materialized?.diagnosticNotice) {
            throw new Error(
              `${materialized.diagnosticNotice} Sign in to the affected MCP server and retry, or provide an explicit finite toolsAllow list containing only currently visible tools. No automation changes were saved.`,
            );
          }
          const configuredTools = materialized
            ? projectCodexExecutableDynamicTools({
                tools: filterCodexDynamicTools(materialized.tools, pluginConfig),
                hookContext,
              }).availableTools
            : [];
          const authorityTools: typeof cronCreatorToolAllowlist = [];
          const captureRef: typeof cronCreatorToolAllowlistCaptureRef = {};
          await captureFinalCodexCronCreatorToolAllowlist(
            authorityTools,
            captureRef,
            [...creatorTools, ...configuredTools],
            { nativeToolSurfaceEnabled },
          );
          if (!captureRef.value) {
            throw new Error("cron creator authority snapshot did not produce provenance");
          }
          options?.signal?.throwIfAborted();
          return Object.freeze({
            tools: Object.freeze(authorityTools.map((entry) => Object.freeze(entry))),
            provenance: Object.freeze(captureRef.value),
            ...(runtimeAuthority ? { runtimeAuthority } : {}),
          });
        } finally {
          await materialized?.dispose();
        }
      };
    }
    return {
      startupClientFactory: handoff?.acquire,
      tools: toolsWithScopedMcp,
      requireExplicitMessageTarget,
      configuredMcp,
      disposeTools,
      configuredMcpOwnershipVersion:
        configuredMcpSurface === "scheduled" ? (1 as const) : undefined,
      captureCronCreatorToolAllowlist,
      scheduledAppAuthoritySourceRef,
      dynamicToolParams,
      compactionPlanState,
      computerContextEpoch,
      toolBridge,
      toolState,
      directToolEndpoint,
      toolOutcomeOrdinals,
      suppressedDynamicToolOutcomeOrdinals,
      allocateCodexToolOutcomeOrdinal,
      runtimeYieldCompletionClaim,
    };
  } catch (error) {
    await disposeTools("error");
    throw error;
  }
}

export type CodexAttemptTools = Awaited<ReturnType<typeof prepareCodexAttemptTools>>;
