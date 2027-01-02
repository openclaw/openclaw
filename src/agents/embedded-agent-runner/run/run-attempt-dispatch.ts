import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import * as sourceTurn from "../../../auto-reply/reply/source-turn-id.js";
import { captureSessionTranscriptTargetBinding } from "../../../config/sessions/transcript-target-binding.js";
import { attachModelProviderRuntimePluginHandle } from "../../../plugins/provider-hook-runtime.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { projectToolGrant } from "../../../shared/tool-grant.js";
import { copyExplicitSkillSelectionFileHost } from "../../../skills/discovery/skill-command-provenance.js";
import { readAccessProgramFallback } from "../../access-program-fallback.js";
import * as runAdmission from "../../admitted-run-context.js";
import { createAgentHarnessCompletionScope } from "../../agent-harness-completion-scope.js";
import { resizeExecApprovalContinuationPrompt } from "../../bash-tools.exec-approval-output.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../defaults.js";
import { prepareDelegationCapability } from "../../delegation-capability.js";
import { fingerprintResolvedProviderAuth } from "../../execution-auth-binding.js";
import { agentHarnessBuildsOpenClawTools } from "../../harness/tool-surface.js";
import { applyAuthHeaderOverride, applyLocalNoAuthHeaderOverride } from "../../model-auth.js";
import {
  resolveTurnCyberAccessProgram,
  resolveCyberAccessProgramForProvider,
  resolveOperatorCompatibleCyberAccessProgram,
} from "../../model-catalog-access-programs.js";
import { recordAdmittedModelRoutingDecision } from "../../model-routing-decision.js";
import { resolvePermittedOperatorCyberAccessPrograms } from "../../operator-access-program.js";
import { assertParticipationRuntime } from "../../participation-ceiling.js";
import {
  bindPluginRuntimeRefreshPending,
  captureAgentPluginRuntimeRefresh,
} from "../../plugin-runtime-refresh.js";
import { resolveReplyExpectation } from "../../reply-completion.js";
import { buildAgentRuntimePlan } from "../../runtime-plan/build.js";
import { resolveSessionPermissionExecMode } from "../../session-permission-exec-mode.js";
import {
  assertRequiredPlacementSandbox,
  prepareSessionPlacementSandbox,
} from "../../session-placement-admission.js";
import { createStableSkillAuthoring } from "../../stable-skill-authoring.js";
import { copyToolGrant } from "../../tool-policy-shared.js";
import { resolveLiveToolResultMaxChars } from "../../tool-result-limits.js";
import { createToolTerminalObserver } from "../../tool-terminal-outcome.js";
import { preparePluginHarnessWorkspace, resolveHarnessWorkspace } from "../../workspace-sandbox.js";
import { appendRecreatedNotice, settleRecreatedNotice } from "../../worktrees/recreated-notice.js";
import { log } from "../logger.js";
import { beginThinkingAttempt } from "../provider-prompt-state.js";
import { remapExplicitSkillSelectionPath, remapSkillReferencePaths } from "../sandbox-skills.js";
import { preparePluginHarnessSkills } from "../skill-runtime.js";
import { prepareEmbeddedThinking } from "../utils.js";
import { readDispatchAccessPrograms } from "./access-program.js";
import { createAttemptContinuationRetryCount } from "./attempt-continuation-retry.js";
import { withPreparedEmbeddedGatewayTools } from "./attempt-gateway-tools.js";
import { resolveEmbeddedAttemptMemoryAudience } from "./attempt-memory-audience.js";
import { applyResolvedToolPromptFinalizer } from "./attempt-prompt-support.js";
import { createPreparedSessionTargetAssertion } from "./attempt-session-target.js";
import { EMBEDDED_RUN_ATTEMPT_DISPATCH_STAGE } from "./attempt-stage-timing.js";
import { prepareAttemptSystemPromptAdditions } from "./attempt-system-prompt-additions.js";
import { flushEmbeddedAttemptTrajectoryRecorder } from "./attempt-trajectory-flush.js";
import { prepareEmbeddedHarnessTrajectory } from "./attempt-trajectory.js";
import { resolveAttemptDispatchSessionTarget } from "./attempt-transcript-helpers.js";
import { resolveAttemptDispatchApiKey } from "./auth-store.js";
import { runEmbeddedAttemptWithBackend } from "./backend.js";
import type { PreparedEmbeddedAttemptDispatchInput } from "./execution-context.js";
import { resolveEmbeddedAttemptBasePrompt } from "./helpers.js";
import { buildPromptImageFailureNotice, formatPromptImageHydrationError } from "./images.js";
import {
  isDeliveredTextToolCallControlTag,
  wrapDeliveredTextToolCallTranscriptPreparer,
} from "./incomplete-turn-recovery.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";
import { preparePlacementReplyMedia } from "./placement-reply-media.js";
import { prepareEmbeddedAttemptPromptExecution } from "./prompt-image-preparation.js";
import { appendWorkspaceDependencyNotice } from "./runtime-context-prompt.js";
import { projectEmbeddedMessageContext } from "./shared-run-context.js";
import { MAX_BEFORE_AGENT_FINALIZE_REVISIONS } from "./terminal-retry-state.js";
import type {
  EmbeddedRunAttemptParams,
  EmbeddedRunAttemptResult,
  NativeAwareEmbeddedRunAttemptParams,
} from "./types.js";

const resolveStableEmbeddedSkillAuthoring = createStableSkillAuthoring();

export async function prepareAndDispatchEmbeddedRunAttempt(
  input: PreparedEmbeddedAttemptDispatchInput,
  onSettledTurn?: EmbeddedRunAttemptParams["onSettledTurn"],
) {
  const { runInput, preparedRuntime, contextEngine, sessionPromptState, terminalRetryState } =
    input;
  const params = runInput.runParams;
  const { workspaceResolution, workspaceDir, bootstrapWorkspaceDir, isCanonicalWorkspace } =
    runInput;
  const { agentDir, resolvedSessionKey, resolvedToolResultFormat } = runInput;
  const { startupStages, emitStartupStageSummary, lifecycleGeneration } = runInput;
  const progress = runInput.progressController;
  const { fastModeAutoOnSeconds, fastModeAutoProgressState, fastModeStartedAtMs } = progress;
  const { maybeAnnounceFastModeAutoOff, notifyExecutionPhase, notifyRunProgress } = progress;
  const { resolveAttemptFastModeParam } = progress;
  const {
    provider,
    modelId,
    requestedModelId,
    expectedHarnessArtifact: expectedArtifact,
    nativeModelOwned,
    authStorage,
    modelRegistry,
    attemptAuthProfileStore,
    lockedProfileId,
    resolveRunAttemptAuthProfileStore,
  } = preparedRuntime;
  const runtime = preparedRuntime.snapshot();
  if (runtime.thinking.kind === "resolved" && !runtime.pluginHarnessOwnsTransport) {
    beginThinkingAttempt(params.runId, runtime.attemptedThinking, runtime.thinking.level);
  }
  const ceiling = runAdmission.readRunOperatorAuthority(params)?.participationCeiling;
  assertParticipationRuntime(ceiling, runtime.agentHarness.id);
  const effectiveModel = attachModelProviderRuntimePluginHandle(
    runtime.effectiveModel,
    runtime.providerRuntimeHandle,
  );

  const { preserveActiveTurn, afterRepetition } = sessionPromptState.activePrompt;
  delete sessionPromptState.activePrompt.afterRepetition;

  if (!input.startupStagesEmitted) {
    startupStages.mark(EMBEDDED_RUN_ATTEMPT_DISPATCH_STAGE.workspace);
  }
  const prompt =
    sessionPromptState.activePrompt.override ??
    resolveEmbeddedAttemptBasePrompt({ provider, prompt: params.prompt });
  const resolvedAttemptApiKey = resolveAttemptDispatchApiKey({
    apiKeyInfo: runtime.apiKeyInfo,
    runtimeAuthState: runtime.runtimeAuthState,
    pluginHarnessOwnsTransport: runtime.pluginHarnessOwnsTransport,
  });
  const attemptFastMode = resolveAttemptFastModeParam();
  const requestedAccessProgram =
    nativeModelOwned && runtime.agentHarness.id === "codex"
      ? params.cyberAccessProgram
      : resolveTurnCyberAccessProgram({
          program: params.cyberAccessProgram,
          provider,
          model: modelId,
          noticeScope: `log:${resolvedSessionKey ?? params.sessionId}`,
          notify: (notice) => log.info(notice),
        });
  const cyberAccessPrograms = nativeModelOwned
    ? undefined
    : await readDispatchAccessPrograms(input, runtime, requestedAccessProgram);
  const attemptAccessProgram =
    requestedAccessProgram === undefined
      ? undefined
      : resolveOperatorCompatibleCyberAccessProgram(
          runAdmission.readRunAccessProgramPolicy(params),
          cyberAccessPrograms,
          requestedAccessProgram,
        );
  const selectedPromptTarget = { ...sessionPromptState.sessionTarget };
  const resolvedSessionTarget = await resolveAttemptDispatchSessionTarget({
    agentId: workspaceResolution.agentId,
    config: params.config,
    sessionKey: resolvedSessionKey,
    promptState: sessionPromptState,
  });
  await sessionPromptState.settleOwnedTranscriptProjection(
    resolvedSessionTarget,
    params.abortSignal,
  );
  const trajectorySessionFile = resolvedSessionTarget?.sessionKey ?? sessionPromptState.sessionFile;
  if (!input.startupStagesEmitted) {
    startupStages.mark(EMBEDDED_RUN_ATTEMPT_DISPATCH_STAGE.prompt);
  }
  const preparedThinking =
    runtime.thinking.kind === "resolved"
      ? prepareEmbeddedThinking(
          runtime.thinking.level,
          runtime.projectThinkingLevel ?? effectiveModel,
        )
      : undefined;
  const runtimePlan = buildAgentRuntimePlan({
    provider,
    modelId,
    preparedModelProfile: runtime.preparedModelProfile,
    ...(preparedRuntime.nativeSessionRuntime?.auth === "native" ? { modelProfile: undefined } : {}),
    model: effectiveModel,
    harnessId: runtime.agentHarness.id,
    harnessRuntime: runtime.agentHarness.id,
    preparedAuthPlan: runtime.activePreparedAuthPlan,
    transportConfig: runtime.transportConfig,
    metadataSnapshot: runtime.pluginMetadataSnapshot,
    providerRuntimeHandle: runtime.providerRuntimeHandle,
    config: params.config,
    workspaceDir,
    agentDir,
    agentId: workspaceResolution.agentId,
    thinkingLevel: preparedThinking?.providerThinkingLevel,
    extraParamsOverride: { ...params.streamParams, fastMode: attemptFastMode },
    cyberAccessPrograms,
    permittedCyberAccessPrograms: resolvePermittedOperatorCyberAccessPrograms(
      runAdmission.readRunAccessProgramPolicy(params),
    ),
  });
  if (!params.admittedRunContext) {
    throw new Error("embedded attempt reached dispatch without an admitted run context");
  }
  const admittedRunContext = params.admittedRunContext;
  const requireActiveAssertion = (signal?: AbortSignal) => {
    const assertion = runAdmission.resolveAdmittedRunActiveAssertion(admittedRunContext, signal);
    if (!assertion) {
      throw runAdmission.createInactiveAdmittedRunError(
        admittedRunContext,
        "embedded attempt reached dispatch without an active admitted run",
      );
    }
    return assertion;
  };
  const assertTrajectoryCurrent = requireActiveAssertion(params.abortSignal);
  const trajectoryRecorder = await prepareEmbeddedHarnessTrajectory({
    attempt: params,
    harness: runtime.agentHarness,
    model: effectiveModel,
    modelId,
    provider,
    runtimePlan,
    sessionId: sessionPromptState.sessionId,
    sessionKey: resolvedSessionKey,
    sessionFile: trajectorySessionFile,
    sessionTarget: resolvedSessionTarget,
    workspaceDir,
  });
  assertTrajectoryCurrent();
  if (!input.startupStagesEmitted) {
    startupStages.mark(EMBEDDED_RUN_ATTEMPT_DISPATCH_STAGE.runtimePlan);
    startupStages.mark(EMBEDDED_RUN_ATTEMPT_DISPATCH_STAGE.dispatch);
    notifyExecutionPhase("attempt_dispatch", { provider, model: modelId });
    emitStartupStageSummary(EMBEDDED_RUN_ATTEMPT_DISPATCH_STAGE.dispatch);
  }
  const fallbackReason = input.resolveRuntimeFallbackReason();
  const explicitAuthProfile = Boolean(
    runtime.lastProfileId && runtime.lastProfileId === lockedProfileId,
  );
  recordAdmittedModelRoutingDecision({
    admittedRunContext: params.admittedRunContext,
    abortSignal: params.abortSignal,
    requestedProvider: params.modelRoutingProvenance?.requestedProvider ?? runInput.provider,
    requestedModel:
      params.modelRoutingProvenance?.requestedModel ?? requestedModelId ?? runInput.modelId,
    selectedProvider: provider,
    selectedModel: modelId,
    selectionMode: explicitAuthProfile ? "explicit" : "automatic",
    credentialProfileId: runtime.lastProfileId,
    fallbackSelected:
      params.modelRoutingProvenance?.stage === "fallback" || Boolean(fallbackReason),
    fallbackReason: params.modelRoutingProvenance?.fallbackReason,
  });
  const { sessionId, sessionFile, suppressNextUserMessagePersistence } = sessionPromptState;
  const skipPreparedUserTurnMessage = sessionPromptState.activePrompt.internal;
  const { sessionManager } = params;
  const { nativeSessionRuntime } = preparedRuntime;
  const authProfileStore = resolveRunAttemptAuthProfileStore();
  const toolAuthProfileStore = agentHarnessBuildsOpenClawTools(runtime.agentHarness.id)
    ? attemptAuthProfileStore
    : undefined;
  const captureRuntimeArtifact = Boolean(params.onSuccessfulAuthBinding || expectedArtifact);
  const beforeAgentFinalizeRevisionAttempts = terminalRetryState.beforeFinalizeRevisionAttempts;
  const fallbackActive =
    modelId !== requestedModelId ||
    params.modelRoutingProvenance?.stage === "fallback" ||
    Boolean(fallbackReason);
  const attemptContextEngine =
    nativeModelOwned && contextEngine?.info.id === "legacy" ? undefined : contextEngine;
  const preparedExecApprovalContinuation = { prompt, transcriptPrompt: params.transcriptPrompt };
  const promptRange = params.execApprovalContinuationPromptRange;
  if (promptRange) {
    const contextWindowTokens = Math.max(
      1,
      Math.floor(
        runtime.contextTokenBudget ??
          effectiveModel.contextWindow ??
          effectiveModel.maxTokens ??
          DEFAULT_CONTEXT_TOKENS,
      ),
    );
    const maxOutputUtf16Units = resolveLiveToolResultMaxChars({ contextWindowTokens });
    const resize = (outputPrompt: string, range = promptRange) =>
      resizeExecApprovalContinuationPrompt({ prompt: outputPrompt, range, maxOutputUtf16Units });
    preparedExecApprovalContinuation.prompt = resize(prompt);
    preparedExecApprovalContinuation.transcriptPrompt =
      params.transcriptPrompt === undefined
        ? undefined
        : resize(
            params.transcriptPrompt,
            params.execApprovalContinuationTranscriptPromptRange ?? promptRange,
          );
    params.userTurnTranscriptRecorder?.replaceTextBeforePersistence?.(
      preparedExecApprovalContinuation.transcriptPrompt ?? preparedExecApprovalContinuation.prompt,
    );
  }
  const assertActiveRun = requireActiveAssertion(params.abortSignal);
  assertActiveRun();
  if (runtime.pluginHarnessOwnsTransport) {
    await params.awaitSessionDiffBaseline?.();
    assertActiveRun();
  }
  using placement = runtime.pluginHarnessOwnsTransport
    ? await preparePluginHarnessWorkspace({
        ...params,
        agentId: workspaceResolution.agentId,
        cwd: undefined,
        sessionId,
        sessionKey: resolvedSessionKey,
        workspaceDir,
      })
    : null;
  using nativePlacement = runtime.pluginHarnessOwnsTransport
    ? null
    : await prepareSessionPlacementSandbox({
        agentId: workspaceResolution.agentId,
        config: params.config,
        sessionId,
        sessionKey: resolvedSessionKey,
        workspaceDir,
        nativeTools: true,
      });
  assertRequiredPlacementSandbox(sessionId, Boolean(nativePlacement?.sandbox));
  assertActiveRun();
  const pluginWorkspace = placement?.workspace;
  const runtimeContextFragments = appendRecreatedNotice(params, pluginWorkspace?.workspaceNotice);
  const continuationRetryCount = createAttemptContinuationRetryCount(
    params,
    runtime,
    { sessionId, agentDir },
    assertActiveRun,
  );
  const promptMedia = pluginWorkspace
    ? await prepareEmbeddedAttemptPromptExecution({
        attempt: { ...params, model: effectiveModel },
        mediaOwnerAgentId: pluginWorkspace.sessionAgentId,
        effectiveFsWorkspaceOnly: pluginWorkspace.effectiveFsWorkspaceOnly,
        effectiveWorkspace: pluginWorkspace.effectiveWorkspace,
        prompt: "",
        sandbox: pluginWorkspace.sandbox,
        skipPromptSubmission: false,
        pluginHarness: true,
      })
    : {
        images: params.images,
        imageOrder: params.imageOrder,
        media: params.media,
        failedMediaCount: 0,
        failedMediaReasons: undefined,
      };
  if (promptMedia.failedMediaCount) {
    log.warn(
      `${formatPromptImageHydrationError(promptMedia, "plugin harness")}; continuing the turn without them`,
    );
  }
  const pluginHarnessPrompt =
    runtime.pluginHarnessOwnsTransport && params.finalizePromptForResolvedTools
      ? applyResolvedToolPromptFinalizer({
          prompt: preparedExecApprovalContinuation.prompt,
          activeToolNames: [],
          finalize: params.finalizePromptForResolvedTools,
        })
      : undefined;
  const pluginSandbox = placement?.sandbox ?? pluginWorkspace?.sandbox;
  const currentInboundContext = await appendWorkspaceDependencyNotice(
    params.currentInboundContext,
    pluginSandbox,
  );
  if (params.permissionMode) {
    params.execOverrides ??= {};
    params.execOverrides.mode = resolveSessionPermissionExecMode({ mode: params.permissionMode });
  }
  const admittedEntry = runInput.sessionAdmission?.entry;
  const entry = admittedEntry?.sessionId === sessionId ? admittedEntry : undefined;
  const promptAdditions =
    !runtime.pluginHarnessOwnsTransport &&
    params.sessionPersistence === "detached" &&
    params.disableTools === true &&
    (params.modelRun === true || params.promptMode === "none")
      ? { extraSystemPrompt: params.extraSystemPrompt }
      : await prepareAttemptSystemPromptAdditions({
          workspaceDir,
          cwd: params.cwd,
          entry,
          senderIsOwner: params.senderIsOwner,
          admittedRunContext: params.admittedRunContext,
          agentId: workspaceResolution.agentId,
          authProfileId: runtime.lastProfileId,
          config: params.config,
          extraSystemPrompt: params.extraSystemPrompt,
          modelId,
          provider,
          sessionId,
          sessionKey: params.sessionKey,
          storePath: params.sessionTarget?.storePath,
          toolsAllow: params.toolsAllow,
        });
  assertActiveRun();
  const { skillsSnapshot, skillReferencePaths } = await preparePluginHarnessSkills({
    assertCurrent: assertActiveRun,
    attempt: {
      bootstrapWorkspaceDir,
      config: params.config,
      contextTokenBudget: runtime.contextTokenBudget,
      skillsSnapshot: params.skillsSnapshot,
      toolExecutionAllow: params.toolExecutionAllow,
    },
    effectiveWorkspace: workspaceDir,
    sandbox: pluginSandbox,
    sessionAgentId: workspaceResolution.agentId,
  });
  const delegationCapability = await prepareDelegationCapability({
    fallbackActive,
    run: params,
    sessionKey: resolvedSessionKey,
    sessionId,
    modelProvider: provider,
    modelId,
  });
  assertActiveRun();
  const { memoryAudience, release: releaseMemoryAudience } =
    await resolveEmbeddedAttemptMemoryAudience({
      run: params,
      agentId: workspaceResolution.agentId,
      sessionKey: resolvedSessionKey,
      sessionId,
      admission: runInput.sessionAdmission,
      assertCallerCurrent: assertActiveRun,
    });
  const attemptControls = runInput.laneController.createAttemptControls({
    admittedRunContext,
    onAbort: () => params.replyOperation?.abortByUser(),
  });
  const pluginRefresh = captureAgentPluginRuntimeRefresh();
  const preparedSessionTargetBinding =
    (!sessionManager || params.sessionPersistence === "detached") &&
    resolvedSessionTarget?.agentId &&
    resolvedSessionTarget.sessionId &&
    resolvedSessionTarget.sessionKey &&
    resolvedSessionTarget.storePath
      ? captureSessionTranscriptTargetBinding({
          ...resolvedSessionTarget,
          agentId: resolvedSessionTarget.agentId,
          sessionId: resolvedSessionTarget.sessionId,
          sessionKey: resolvedSessionTarget.sessionKey,
          storePath: resolvedSessionTarget.storePath,
        })
      : undefined;
  using preparedSessionTargetScope = preparedSessionTargetBinding
    ? createPreparedSessionTargetAssertion({
        runId: params.runId,
        sessionId,
        sessionPromptState,
        selectedPromptTarget,
        isAttemptCurrent: attemptControls.isAttemptCurrent,
        assertActiveRun,
      })
    : undefined;
  const preparedSessionTarget =
    preparedSessionTargetBinding && preparedSessionTargetScope
      ? {
          target: preparedSessionTargetBinding,
          assertCurrent: preparedSessionTargetScope.assertCurrent,
        }
      : undefined;
  const attemptBase = {
    ...(preserveActiveTurn && { preserveActiveTurn }),
    modelCallSequence: (runInput.modelCallSequence ??= { value: 0 }),
    projectMemoryBudget: runInput.projectMemoryBudget,
    bindWatchdogAttempt: attemptControls.bindWatchdogAttempt,
    providerReviewAcknowledgment: params.providerReviewAcknowledgment,
    awaitSessionDiffBaseline: params.awaitSessionDiffBaseline,
    pluginRuntimeRefreshPending: bindPluginRuntimeRefreshPending(pluginRefresh),
    registerPluginRuntimeRefreshConsumer: (isCurrent) => {
      if (attemptControls.isCurrent()) {
        pluginRefresh.bindConsumer(() => attemptControls.isCurrent() && isCurrent());
      }
    },
    pluginRuntimeRefreshMessages: params.pluginRuntimeRefreshMessages,
    pluginRuntimeRefreshUserPrompt: params.pluginRuntimeRefreshUserPrompt,
    continuation: sessionPromptState.continuation,
    runCleanupSettlement: params.runCleanupSettlement,
    joinObservation: params.joinObservation,
    onMemoryFlushModelProgress: params.onMemoryFlushModelProgress,
    onReplyUsage: params.onReplyUsage,
    permissionChange: input.permissionChange,
    admittedRunContext: params.admittedRunContext,
    startedAtMs: runInput.startedAtMs,
    contextEngineAgentId: runInput.contextEngineAgentId,
    ...(runtime.pluginHarnessOwnsTransport ? { sandbox: pluginSandbox } : {}),
    ...(nativePlacement?.sandbox ? { nativePlacementSandbox: nativePlacement.sandbox } : {}),
    operation: "attempt",
    sessionId,
    sessionKey: resolvedSessionKey,
    toolUsageRankingSeed: entry?.toolUsageRankingSeed,
    promptCacheKeepWarm: params.promptCacheKeepWarm ?? entry?.promptCacheKeepWarm,
    memoryAudience,
    conversationRecall: params.conversationRecall,
    promptCacheKey: params.promptCacheKey,
    promptCacheLifecycleRevision: entry?.lifecycleRevision,
    sandboxSessionKey: params.sandboxSessionKey,
    sandboxAgentId: params.sandboxAgentId,
    trigger: params.trigger,
    terminalReplyExpectation: resolveReplyExpectation(params),
    memoryFlushWritePath: params.memoryFlushWritePath,
    memoryFlushTools: params.memoryFlushTools,
    messageChannel: params.messageChannel,
    messageProvider: params.messageProvider,
    clientCaps: params.clientCaps,
    bootstrapUserProfileId: params.bootstrapUserProfileId,
    sessionUserProfileId: params.sessionUserProfileId,
    gatewayUiCommandTarget: params.gatewayUiCommandTarget,
    mcpRequesterProfileId: params.mcpRequesterProfileId,
    pinnedWidgetAuthoring: params.pinnedWidgetAuthoring,
    toolBindings: params.toolBindings,
    chatType: params.chatType,
    agentAccountId: params.agentAccountId,
    conversationRoutePeerId: params.conversationRoutePeerId,
    messageTo: params.messageTo,
    messageThreadId: params.messageThreadId,
    conversationToolPolicy: params.conversationToolPolicy,
    messageActionTurnCapability: params.messageActionTurnCapability,
    groupId: params.groupId,
    groupChannel: params.groupChannel,
    groupSpace: params.groupSpace,
    memberRoleIds: params.memberRoleIds,
    spawnedBy: params.spawnedBy,
    toolPolicyCeilingOrigin: params.toolPolicyCeilingOrigin,
    isCanonicalWorkspace,
    ...projectEmbeddedMessageContext(params),
    hasRepliedRef: params.hasRepliedRef,
    sessionFile,
    ...(sessionManager ? { sessionManager } : { sessionTarget: resolvedSessionTarget }),
    preparedSessionTarget,
    trajectoryRecorder: trajectoryRecorder ?? undefined,
    ...resolveHarnessWorkspace(workspaceDir, params, pluginWorkspace, pluginSandbox),
    bootstrapWorkspaceDir,
    permissionMode: params.permissionMode,
    fullAccessConsentSessionId:
      pluginWorkspace?.sessionPermissionPolicy?.fullAccessConsentSessionId,
    requireWorkspaceOnly: params.requireWorkspaceOnly,
    agentDir,
    preparedModelRuntime: runInput.preparedModelRuntime,
    config: params.config,
    transportConfig: runtime.transportConfig,
    toolOverrides: params.toolOverrides,
    allowGatewaySubagentBinding: params.allowGatewaySubagentBinding,
    ...(attemptContextEngine
      ? {
          contextEngine: attemptContextEngine,
          contextWindowInfo: runtime.contextWindowInfo,
        }
      : {}),
    ...(runtime.contextTokenBudget === undefined
      ? {}
      : { contextTokenBudget: runtime.contextTokenBudget }),
    ...(runtime.modelContextWindow === undefined
      ? {}
      : { modelContextWindow: runtime.modelContextWindow }),
    ...(runtime.authoredContextTokenCap === undefined
      ? {}
      : { authoredContextTokenCap: runtime.authoredContextTokenCap }),
    skillsSnapshot,
    prompt: remapSkillReferencePaths(
      promptMedia.failedMediaCount
        ? `${(pluginHarnessPrompt ?? preparedExecApprovalContinuation.prompt).trimEnd()}\n\n${buildPromptImageFailureNotice(promptMedia.failedMediaCount)}`
        : (pluginHarnessPrompt ?? preparedExecApprovalContinuation.prompt),
      skillReferencePaths,
    ),
    transcriptPrompt:
      pluginHarnessPrompt !== undefined && params.transcriptPrompt === undefined
        ? preparedExecApprovalContinuation.prompt
        : preparedExecApprovalContinuation.transcriptPrompt,
    finalizePromptForResolvedTools:
      pluginHarnessPrompt === undefined ? params.finalizePromptForResolvedTools : undefined,
    userTurnTranscriptRecorder: params.userTurnTranscriptRecorder,
    onContextEngineTurnCandidate: params.onContextEngineTurnCandidate,
    skipPreparedUserTurnMessage,
    afterRepetition,
    replayCurrentTranscript: sessionPromptState.activePrompt.replayCurrentTranscript,
    currentInboundEventKind: params.currentInboundEventKind,
    currentInboundContext,
    explicitSkillSelections: params.explicitSkillSelections?.map((selection) =>
      copyExplicitSkillSelectionFileHost(selection, {
        ...selection,
        path: remapExplicitSkillSelectionPath(selection, skillReferencePaths),
      }),
    ),
    images: promptMedia.images,
    imageOrder: promptMedia.imageOrder,
    media: promptMedia.media,
    clientConversation:
      runtime.pluginHarnessOwnsTransport || fallbackActive ? undefined : params.clientConversation,
    clientTools: params.clientTools,
    disableTools: params.disableTools,
    provider,
    modelId,
    requestedModelId,
    fallbackActive,
    fallbackReason,
    delegationCapability,
    isFinalFallbackAttempt: params.isFinalFallbackAttempt,
    agentHarnessId: runtime.agentHarness.id,
    agentHarnessRuntimeOverride: runtime.agentHarness.id,
    modelSelectionLocked: params.modelSelectionLocked,
    modelFallbacksOverride: params.modelFallbacksOverride,
    ...(input.summaryFallback &&
    input.runInput.fallbackConfigured &&
    !fallbackActive &&
    input.preparedRuntime.genericCompactionRecoveryAllowed
      ? { summaryFallback: input.summaryFallback }
      : {}),
    ...(input.rejectedPrompt && { rejectedPrompt: input.rejectedPrompt }),
    ...(captureRuntimeArtifact ? { captureRuntimeArtifact: true } : {}),
    ...(expectedArtifact?.artifact && { expectedRuntimeArtifact: expectedArtifact.artifact }),
    ...(params.sessionKey
      ? {
          agentHarnessCompletionScope: createAgentHarnessCompletionScope({
            requesterSessionKey: params.sessionKey,
            requesterAgentId: workspaceResolution.agentId,
            gatewayContextResolver: getGatewayContextResolver(params.admittedRunContext),
          }),
        }
      : {}),
    runtimePlan,
    observeToolTerminal: createToolTerminalObserver(
      params.runId,
      params.trigger === "cron" ? params.modelWorkState : undefined,
    ),
    model: applyAuthHeaderOverride(
      applyLocalNoAuthHeaderOverride(
        effectiveModel,
        runtime.runtimeAuthState ?? runtime.apiKeyInfo,
      ),
      runtime.runtimeAuthState !== null ? null : runtime.apiKeyInfo,
      runtime.transportConfig,
    ),
    resolvedApiKey: resolvedAttemptApiKey,
    exchangedKeyHash: fingerprintResolvedProviderAuth(
      runtime.runtimeAuthState && {
        apiKey: runtime.runtimeAuthState.sourceApiKey,
        mode: "api-key",
        source: "attempt",
      },
    ),
    authProfileId: runtime.lastProfileId,
    authProfileIdSource: explicitAuthProfile ? "user" : "auto",
    initialReplayState: input.replayState,
    authStorage,
    authProfileStore,
    toolAuthProfileStore,
    modelRegistry,
    agentId: workspaceResolution.agentId,
    thinkingExplicit: params.thinkingExplicit,
    cyberAccessProgram: attemptAccessProgram,
    onToolOutcome: input.observeToolOutcome,
    isTurnTainted: input.isTurnTainted,
    allocateToolOutcomeOrdinal: input.allocateToolOutcomeOrdinal,
    onToolStreamBoundary: maybeAnnounceFastModeAutoOff,
    onRunProgress: notifyRunProgress,
    fastMode: attemptFastMode,
    fastModeAuto: params.fastMode === "auto",
    ...(params.fastMode === "auto"
      ? {
          fastModeStartedAtMs,
          fastModeAutoOnSeconds,
          fastModeAutoProgressState,
        }
      : {}),
    verboseLevel: params.verboseLevel,
    reasoningLevel: params.reasoningLevel,
    toolResultFormat: resolvedToolResultFormat,
    toolProgressDetail: params.toolProgressDetail,
    execSession: params.execSession,
    execOverrides: params.execOverrides,
    bashElevated: params.bashElevated,
    timeoutMs: params.timeoutMs,
    runTimeoutOverrideMs: params.runTimeoutOverrideMs,
    runId: params.runId,
    lifecycleGeneration,
    abortSignal: attemptControls.abortSignal,
    onAttemptDeadlineChanged: attemptControls.onAttemptDeadlineChanged,
    onAttemptTimeout: attemptControls.onAttemptTimeout,
    onAttemptAbort: attemptControls.onAttemptAbort,
    onSettledTurn,
    replyOperation: params.replyOperation,
    shouldEmitToolResult: params.shouldEmitToolResult,
    shouldEmitToolOutput: params.shouldEmitToolOutput,
    onPartialReply: params.onPartialReply,
    onAssistantMessageStart: params.onAssistantMessageStart,
    onCommentaryText: params.onCommentaryText,
    onBlockReply:
      terminalRetryState.allowLiteralTextToolCallConfirmation && params.onBlockReply
        ? (payload, context) => {
            const hasMedia = Boolean(payload.mediaUrls?.some((url) => url.trim()));
            if (!hasMedia && isDeliveredTextToolCallControlTag(payload.text)) {
              return undefined;
            }
            return params.onBlockReply?.(payload, context);
          }
        : params.onBlockReply,
    onBlockReplyFlush: params.onBlockReplyFlush,
    blockReplyBreak: params.blockReplyBreak,
    blockReplyChunking: params.blockReplyChunking,
    onReasoningStream: params.onReasoningStream,
    streamReasoningInNonStreamModes: params.streamReasoningInNonStreamModes,
    onReasoningEnd: params.onReasoningEnd,
    onToolResult: params.onToolResult,
    onAgentToolResult: params.onAgentToolResult,
    onAgentEvent: async (event) => params.onAgentEvent?.(event),
    deferTerminalLifecycle: params.deferTerminalLifecycle ?? params.deferTerminalLifecycleEnd,
    onDeferredLifecycleOwner: params.onDeferredLifecycleOwner,
    onDeferredLifecycleAbort: params.onDeferredLifecycleAbort,
    onExecutionPhase: pluginWorkspace
      ? (info) => {
          if (info.phase === "turn_accepted" || info.phase === "model_call_started") {
            settleRecreatedNotice(params.sessionKey, { ...params, runtimeContextFragments });
          }
          params.onExecutionPhase?.(info);
        }
      : params.onExecutionPhase,
    ...promptAdditions,
    extraSystemPromptTurnContext: params.extraSystemPromptTurnContext,
    preparedTtsPreferences: params.preparedTtsPreferences,
    sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
    messageToolFinalByDefault: params.messageToolFinalByDefault,
    silentReplyPromptMode: params.silentReplyPromptMode,
    taskSuggestionDeliveryMode: params.taskSuggestionDeliveryMode,
    typedInChatWindow: params.typedInChatWindow,
    inputProvenance: params.inputProvenance,
    trustedInternalHandoff: params.trustedInternalHandoff,
    scheduledToolPolicy: params.scheduledToolPolicy,
    runtimePluginToolGrant: params.runtimePluginToolGrant,
    cronCreatorAuthorityCapability: params.cronCreatorAuthorityCapability,
    cronCreatorAuthorityUnavailableReason: params.cronCreatorAuthorityUnavailableReason,
    streamParams: params.streamParams,
    modelRun: params.modelRun,
    disableTrajectory: params.disableTrajectory,
    skillLibraryAuthoring: resolveStableEmbeddedSkillAuthoring(
      params.sessionKey,
      params.skillLibraryAuthoring,
      runInput.sessionAdmission?.sessionKey === resolvedSessionKey ? entry : undefined,
    ),
    promptMode: params.promptMode,
    ownerNumbers: params.ownerNumbers,
    enforceFinalTag: params.enforceFinalTag,
    silentExpected: params.silentExpected,
    suppressLiveStreamOutput:
      params.suppressLiveStreamOutput ||
      Boolean(terminalRetryState.allowLiteralTextToolCallConfirmation),
    bootstrapContextMode: params.bootstrapContextMode,
    bootstrapContextRunKind: params.bootstrapContextRunKind,
    jobId: params.jobId,
    scheduledRuntimeAuthority: params.scheduledRuntimeAuthority,
    scheduledRuntimeAuthorityRecoveryRequired: params.scheduledRuntimeAuthorityRecoveryRequired,
    ...projectToolGrant(copyToolGrant(params.toolsAllow)),
    toolExecutionAllow: params.toolExecutionAllow,
    sessionForkRequest: params.sessionForkRequest,
    toolAuthorityFingerprint: params.toolAuthorityFingerprint,
    sessionPersistence: params.sessionPersistence,
    providerStateScope: params.providerStateScope,
    compactionCountOwner: "caller",
    toolRepeatRecovery: runInput.toolRepeatRecovery,
    onContextAccountingEvent: params.onContextAccountingEvent,
    onCompactionRequestBudget: params.onCompactionRequestBudget,
    ...(params.beforeRecoveryCompaction
      ? { beforeRecoveryCompaction: params.beforeRecoveryCompaction }
      : {}),
    ...(params.systemAgentTool ? { systemAgentTool: params.systemAgentTool } : {}),
    cleanupBundleMcpOnRunEnd: params.cleanupBundleMcpOnRunEnd,
    oneShotCliRun: params.oneShotCliRun,
    disableMessageTool: params.disableMessageTool,
    progressCardVisibleInChat: params.progressCardVisibleInChat,
    swarmCollector: params.swarmCollector,
    swarmOutputSchema: params.swarmOutputSchema,
    codeModeOverride: params.codeModeOverride,
    disableToolSearch: params.disableToolSearch,
    compactionForbidden: params.disableCompactionRecovery,
    reuseChatPrompt: params.reuseChatPrompt,
    onlyAccount: params.onlyAccount,
    sessionReadScopeKey: params.sessionReadScopeKey,
    blindPrompt: params.blindPrompt,
    forceMessageTool: params.forceMessageTool,
    requireExplicitMessageTarget: params.requireExplicitMessageTarget,
    internalEvents: params.internalEvents,
    runtimeContextFragments,
    bootstrapPromptWarningSignaturesSeen: input.bootstrapPromptWarningSignaturesSeen,
    bootstrapPromptWarningSignature: input.bootstrapPromptWarningSignaturesSeen.at(-1),
    suppressNextUserMessagePersistence,
    beforeAgentFinalizeRevisionAttempts,
    completionCheck: terminalRetryState.completionCheck,
    maxBeforeAgentFinalizeRevisions: MAX_BEFORE_AGENT_FINALIZE_REVISIONS,
    suppressTranscriptOnlyAssistantPersistence: params.suppressTranscriptOnlyAssistantPersistence,
    assistantErrorTranscript: params.assistantErrorTranscript,
    onUserMessagePersisted: sessionPromptState.onUserMessagePersisted,
    onUserMessagePersistenceInvalidated: () => {
      sessionPromptState.activePrompt.persisted = false;
    },
    prepareAssistantTranscriptMessage: terminalRetryState.allowLiteralTextToolCallConfirmation
      ? wrapDeliveredTextToolCallTranscriptPreparer(params.prepareAssistantTranscriptMessage)
      : params.prepareAssistantTranscriptMessage,
    privateCompletion: params.privateCompletion,
    ...continuationRetryCount.capability,
  } satisfies Omit<
    EmbeddedRunAttemptInternalParams,
    "thinkLevel" | "expectedSessionRuntimeOwnership"
  > & {
    agentId: string;
    sessionKey: string;
    agentHarnessId: string;
  };
  const modelChangedFromRequest =
    normalizeProviderId(provider) !== normalizeProviderId(runInput.provider) ||
    modelId !== runInput.modelId ||
    modelId !== requestedModelId;
  const harnessRequestedThinkLevel = params.requestedThinkLevel ?? params.thinkLevel;
  const attemptParams: EmbeddedRunAttemptInternalParams<NativeAwareEmbeddedRunAttemptParams> & {
    agentId: string;
    sessionKey: string;
    agentHarnessId: string;
  } =
    runtime.thinking.kind === "native"
      ? {
          ...attemptBase,
          expectedSessionRuntimeOwnership: { model: "native", auth: "native" },
          ...(runtime.thinking.requestedLevel === undefined
            ? {}
            : { thinkLevel: runtime.thinking.requestedLevel }),
        }
      : {
          ...attemptBase,
          thinkLevel: runtime.thinking.level,
          ...(!runtime.pluginHarnessOwnsTransport ? { preparedThinking } : {}),
          ...(runtime.pluginHarnessOwnsTransport &&
          harnessRequestedThinkLevel !== undefined &&
          params.thinkingExplicit !== false
            ? {
                requestedThinkLevel: harnessRequestedThinkLevel,
                ...(fallbackActive ||
                modelChangedFromRequest ||
                params.thinkingTurnExplicit !== true
                  ? { allowThinkLevelClamp: true }
                  : {}),
              }
            : {}),
          ...(nativeSessionRuntime
            ? {
                expectedSessionRuntimeOwnership: {
                  model: "native",
                  auth: nativeSessionRuntime.auth,
                  ...(nativeSessionRuntime.auth === "host"
                    ? { modelRef: nativeSessionRuntime.modelRef }
                    : {}),
                },
              }
            : {}),
        };
  sourceTurn.copyChannelSourceTurnContext(attemptParams, params);
  let rawAttempt: EmbeddedRunAttemptResult;
  try {
    rawAttempt = await withPreparedEmbeddedGatewayTools(attemptParams, () => {
      assertActiveRun();
      placement?.assertCurrent();
      nativePlacement?.assertCurrent();
      return runEmbeddedAttemptWithBackend(attemptParams, nativeSessionRuntime, params.media);
    });
  } finally {
    attemptControls.close();
    try {
      if (trajectoryRecorder) {
        await flushEmbeddedAttemptTrajectoryRecorder({
          runId: params.runId,
          sessionId,
          trajectoryRecorder,
          log,
        });
      }
    } finally {
      releaseMemoryAudience();
    }
  }

  const originalAccessProgram =
    params.cyberAccessProgram ??
    readAccessProgramFallback(runtimePlan.transport.extraParams)?.previous;
  const effectiveAccessProgram =
    rawAttempt.cyberAccessProgram ??
    resolveCyberAccessProgramForProvider(
      originalAccessProgram,
      rawAttempt.runtimeModelSelection?.provider ?? provider,
    ).program;
  if (originalAccessProgram !== undefined && effectiveAccessProgram !== undefined) {
    rawAttempt.cyberAccessProgramFallback =
      effectiveAccessProgram === originalAccessProgram
        ? undefined
        : { previous: originalAccessProgram, program: effectiveAccessProgram };
  }
  if (
    params.cyberAccessProgram !== undefined &&
    params.cyberAccessProgram ===
      resolveCyberAccessProgramForProvider(
        params.cyberAccessProgram,
        rawAttempt.runtimeModelSelection?.provider ?? provider,
      ).program &&
    rawAttempt.cyberAccessProgram !== undefined &&
    rawAttempt.cyberAccessProgram !== params.cyberAccessProgram
  ) {
    rawAttempt.cyberAccessProgramRepair = {
      previous: params.cyberAccessProgram,
      program: rawAttempt.cyberAccessProgram,
    };
  }
  if (pluginWorkspace?.sandboxRuntime) {
    rawAttempt.sandboxRuntime = pluginWorkspace.sandboxRuntime;
  }
  await preparePlacementReplyMedia({
    attempt: attemptParams,
    config: params.config,
    result: rawAttempt,
    sandbox: nativePlacement?.sandbox,
    assertCurrent: () => {
      assertActiveRun();
      nativePlacement?.assertCurrent();
    },
    signal: params.abortSignal ?? new AbortController().signal,
  });
  continuationRetryCount.applyTo(rawAttempt);
  return {
    dispatchedAttempt: { rawAttempt, preparedAttempt: attemptParams },
    runtime,
    providerThinkingLevel: preparedThinking?.providerThinkingLevel,
    runtimePlan,
    startupStagesEmitted: true,
  };
}
