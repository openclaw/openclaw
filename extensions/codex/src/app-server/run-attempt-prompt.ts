import { IMAGE_BLOCK_TOKENS } from "openclaw/plugin-sdk/agent-core";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import {
  assembleHarnessContextEngine,
  CODEX_APP_SERVER_CONTEXT_ENGINE_HOST,
  embeddedAgentLog,
  formatErrorMessage,
  resolveAgentHarnessBeforePromptBuildResult,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  type ContextHandoffRecord,
  hasHistoryRecoveryTools,
  selectNativeSwitchHistory,
} from "openclaw/plugin-sdk/agent-harness-session-runtime";
import { getSessionEntryAsync } from "openclaw/plugin-sdk/session-store-runtime";
import {
  buildCodexSystemPromptReport,
  buildCodexThreadModelReport,
  prependCodexOpenClawPromptContext,
  resolveCodexDeliveryHintPreservedInputRange,
} from "./attempt-context.js";
import { isNonEmptyString } from "./attempt-workspace-context.js";
import type { CodexNativeModelContext } from "./client-workspace-state.js";
import { projectCodexModelHistory } from "./codex-model-history.js";
import { reserveCodexHistoryBudget } from "./context-engine-history-items.js";
import { prepareCodexContextEngineHistory } from "./context-engine-history.js";
import {
  CODEX_TURN_START_TEXT_INPUT_MAX_CHARS,
  fitCodexProjectedContextForTurnStart,
  CodexContextAttachmentError,
  projectContextEngineAssemblyForCodex,
  resolveProjectionPromptBudgetTokens,
  type CodexProjectedImageGroup,
} from "./context-engine-projection.js";
import { joinPresentSections, renderCodexThreadPolicy } from "./developer-instruction-sections.js";
import { flattenCodexDynamicToolFunctions } from "./protocol.js";
import type { CodexAttemptContext } from "./run-attempt-context.js";
import { estimateCodexAppServerProjectedTurnTokens } from "./run-attempt-lifecycle.js";
import {
  hasCodexContinuity,
  resolveCodexPromptContinuity,
  selectFreshHistory,
  selectCodexStaleBindingDelta,
} from "./run-attempt-prompt-continuity.js";
import {
  bindCodexFrozenPrompt,
  resolveCodexShiftedPromptRanges,
} from "./run-attempt-prompt-ranges.js";
import { prependCurrentInboundContext } from "./run-attempt-state.js";
import { rotateOversizedCodexAppServerStartupBinding } from "./startup-binding.js";
import type { PreparedCodexThreadPrompt } from "./thread-configuration-options.js";
import type { CodexAppServerThreadLifecycleBinding } from "./thread-lifecycle-types.js";
import { hasAuthoredCodexBaseInstructions } from "./thread-prompt.js";
import { resolveCodexProjectionStartupBinding } from "./thread-restricted-resume.js";
import { buildCodexHistoryProvenancePrefix, buildTurnCollaborationMode } from "./turn-params.js";

export async function prepareCodexAttemptPrompt(context: CodexAttemptContext) {
  const {
    runtime,
    attemptTools,
    historyState,
    hookContext,
    workspaceBootstrapContext,
    buildActiveContextEngineRuntimeContext,
    baseDeveloperInstructions,
    openClawBaseInstructions,
    buildOpenClawPromptContext,
    skillsInstructions,
    refreshableInstructions,
    promptState,
    codexContextProjectionMaxChars,
    codexContinuityProjectionMaxChars,
  } = context;
  const {
    connection,
    runtimeParams,
    effectiveContextTokenBudget,
    effectiveRuntimeModelId,
    effectiveRuntimeProviderId,
  } = runtime;
  const {
    params,
    activeContextEngine,
    usesSupervisionConnection,
    mutable,
    isInactiveThreadBootstrapBinding,
    bindingStore,
    bindingIdentity,
    agentDir,
    appServer,
    contextSessionKey,
    effectiveWorkspace,
    sandbox,
  } = connection;
  const { toolBridge } = attemptTools;
  const collaboration = buildTurnCollaborationMode(params).settings;
  const isTelegram = (params.messageChannel ?? params.messageProvider) === "telegram";
  const usesSelectedHistory = Boolean(
    activeContextEngine ||
    (!usesSupervisionConnection && params.hostCapabilities.prepareBoundedSeed),
  );
  const configuredContextBudget =
    usesSelectedHistory &&
    !usesSupervisionConnection &&
    (params.authoredContextTokenCap || params.hostCapabilities.prepareBoundedSeed) &&
    effectiveContextTokenBudget
      ? effectiveContextTokenBudget
      : undefined;
  const availableToolNames = () =>
    flattenCodexDynamicToolFunctions(toolBridge.availableSpecs)
      .map((tool) => tool.name)
      .filter(isNonEmptyString);
  const availableRecoveryTools = () => {
    if (!params.hostCapabilities.canSearchCurrentSessionHistory?.(contextSessionKey)) {
      return new Set<string>();
    }
    const available = new Set(availableToolNames());
    return new Set(
      toolBridge.callableTools.map((tool) => tool.name).filter((name) => available.has(name)),
    );
  };
  const historyRecovery = () => hasHistoryRecoveryTools(availableRecoveryTools());
  let turnHistoryRecovery: boolean | "compact" = false;
  const nativeHistoryProvenancePrefix =
    params.trigger === "user" ? buildCodexHistoryProvenancePrefix(params) : undefined;
  const forkedSession =
    !mutable.startupBinding?.threadId && params.sessionTarget
      ? await getSessionEntryAsync({
          ...params.sessionTarget,
          sessionKey: contextSessionKey,
          hydrateSkillPromptRefs: false,
          readConsistency: "latest",
        })
      : undefined;
  connection.assertCurrent();
  const preserveForkedToolResults = Boolean(
    forkedSession?.sessionId === params.sessionId &&
    forkedSession.createdVia === "spawn" &&
    forkedSession.parentSessionKey &&
    forkedSession.parentSessionKey !== contextSessionKey &&
    forkedSession.forkSource?.sessionKey === forkedSession.parentSessionKey &&
    forkedSession.forkSource.sessionId !== params.sessionId,
  );
  // Tool payloads reach Codex only here; elsewhere calls and results both render empty.
  const preserveToolPayloads = Boolean(
    params.continuation || params.pluginRuntimeRefreshMessages || preserveForkedToolResults,
  );
  let contextImageGroups: CodexProjectedImageGroup[] = [];
  let turnContextImageGroups: CodexProjectedImageGroup[] = [];
  const assertProjectionCurrent = () => {
    params.hostCapabilities.assertActive();
    connection.assertCurrent();
    connection.runAbortController.signal.throwIfAborted();
  };
  const inputAttachmentNote = (
    await connection.prepareInputAttachments({
      maxChars: Math.max(
        0,
        CODEX_TURN_START_TEXT_INPUT_MAX_CHARS -
          (nativeHistoryProvenancePrefix?.length ?? 0) -
          params.prompt.length -
          2,
      ),
      assertCurrent: assertProjectionCurrent,
      signal: connection.runAbortController.signal,
    })
  )?.text;
  assertProjectionCurrent();
  const admittedMessage =
    params.userTurnTranscriptRecorder?.message ??
    (await params.userTurnTranscriptRecorder?.resolveMessage());
  assertProjectionCurrent();
  const currentUserTurnIdempotencyKey = params.pluginRuntimeRefreshMessages
    ? undefined
    : admittedMessage?.idempotencyKey;
  const currentMedia =
    isTelegram && currentUserTurnIdempotencyKey && admittedMessage && !params.images?.length
      ? await params.hostCapabilities.prepareContextMedia?.({
          message: (await params.userTurnTranscriptRecorder?.resolveMessage()) ?? admittedMessage,
          maxChars: 0,
        })
      : undefined;
  assertProjectionCurrent();
  const imageHistory = isTelegram
    ? params.images?.length || currentMedia?.hasImageAttachments
      ? "none"
      : "latest-turn"
    : undefined;
  const prepareFileContext: NonNullable<
    Parameters<typeof projectContextEngineAssemblyForCodex>[0]["prepareFileContext"]
  > = async (message, maxChars) => {
    const prepare = params.hostCapabilities.prepareContextMedia;
    if (!prepare) {
      throw new CodexContextAttachmentError(
        "Saved attachments require a newer OpenClaw host. Update the Gateway and Codex plugin together, then retry.",
      );
    }
    try {
      const files = await prepare({ message, maxChars });
      assertProjectionCurrent();
      return files;
    } catch (error) {
      assertProjectionCurrent();
      throw new CodexContextAttachmentError(
        "Saved attachment preparation failed. Retry the request after checking the attachment source.",
        { cause: error },
      );
    }
  };
  // A switch or fallback into Codex seeds a bounded history; the transcript is unchanged. The
  // turn's reply records the view, so the run's later fresh threads keep it.
  let contextHandoff: ContextHandoffRecord | undefined;
  const selectSwitchView = (messages: AgentMessage[], maxBytes?: number) => {
    if (params.continuation || params.pluginRuntimeRefreshMessages) {
      return undefined;
    }
    return selectNativeSwitchHistory({
      messages: messages.filter(
        (message) =>
          !currentUserTurnIdempotencyKey ||
          Reflect.get(message, "idempotencyKey") !== currentUserTurnIdempotencyKey,
      ),
      route: `${params.provider}/${params.modelId}`,
      sessionKey: contextSessionKey,
      historyTool: availableToolNames().includes("sessions_history"),
      searchTool: availableToolNames().includes("sessions_search"),
      contextTokens: effectiveContextTokenBudget ?? params.model.contextWindow,
      config: params.config,
      ...(maxBytes !== undefined && { maxBytes }),
    });
  };
  const switchHistory = (messages: AgentMessage[]) => {
    const view = selectSwitchView(messages);
    contextHandoff = view?.record;
    return view?.messages;
  };
  const applyContinuityProjection = async (
    messages = selectFreshHistory(projectCodexModelHistory(historyState.messages, admittedMessage)),
  ) => {
    const projection = await projectContextEngineAssemblyForCodex({
      assembledMessages: projectCodexModelHistory(
        [...(switchHistory(messages) ?? messages), ...(params.continuation?.messages ?? [])],
        admittedMessage,
      ),
      sourceReplyHistory: [...historyState.messages, ...(params.continuation?.messages ?? [])],
      prompt: params.prompt,
      maxRenderedContextChars: codexContinuityProjectionMaxChars,
      toolPayloadMode: preserveToolPayloads ? "preserve" : "elide",
      prepareFileContext,
      currentUserTurnIdempotencyKey,
      currentUserMessage: admittedMessage,
      imageHistory,
      historyRecovery: historyRecovery(),
    });
    assertProjectionCurrent();
    turnHistoryRecovery = projection.historyRecovery ?? false;
    contextImageGroups = projection.imageGroups ?? [];
    promptState.promptText = projection.promptText;
    promptState.promptContextRange = projection.promptContextRange;
    promptState.noEngineContinuityProjectionApplied = true;
  };
  let preparedBootstrapProjection:
    | (() => ReturnType<typeof projectContextEngineAssemblyForCodex>)
    | undefined;
  let contextEngineBootstrapPromptApplied = false;
  let replacedSystemPromptForBudget: string | undefined;
  const applySelectedHistoryProjection = async (
    decisionStartupBinding: typeof mutable.startupBinding,
  ) => {
    turnHistoryRecovery = false;
    const promptBudget = configuredContextBudget
      ? {
          contextTokens: configuredContextBudget,
          reserveTokens:
            configuredContextBudget -
            resolveProjectionPromptBudgetTokens({ contextTokenBudget: configuredContextBudget }),
          inputTokens: (params.images?.length ?? 0) * IMAGE_BLOCK_TOKENS,
          systemPrompt: joinPresentSections(
            ...(replacedSystemPromptForBudget !== undefined
              ? [replacedSystemPromptForBudget]
              : [openClawBaseInstructions, baseDeveloperInstructions]),
            refreshableInstructions,
            collaboration.developer_instructions ?? undefined,
            JSON.stringify(toolBridge.specs),
          ),
          prompt: joinPresentSections(
            params.prompt,
            params.currentInboundContext?.text,
            buildOpenClawPromptContext(true),
            inputAttachmentNote,
          ),
        }
      : undefined;
    const historyBudget = reserveCodexHistoryBudget(promptBudget);
    try {
      const assembled: Awaited<ReturnType<typeof assembleHarnessContextEngine>> =
        activeContextEngine
          ? await assembleHarnessContextEngine({
              contextEngine: activeContextEngine,
              sessionId: runtimeParams.sessionId,
              sessionKey: contextSessionKey,
              messages: historyState.messages,
              tokenBudget: effectiveContextTokenBudget,
              ...(historyBudget ? { promptBudget: historyBudget.promptBudget } : {}),
              availableTools: new Set(availableToolNames()),
              citationsMode: params.config?.memory?.citations,
              sandboxed: sandbox?.enabled === true,
              modelId: effectiveRuntimeModelId,
              contextEngineHostSupport: CODEX_APP_SERVER_CONTEXT_ENGINE_HOST,
              runtimeId: params.hostCapabilities.prepareBoundedSeed ? "codex" : undefined,
              providerId: effectiveRuntimeProviderId,
              requestedModelId: usesSupervisionConnection ? undefined : params.requestedModelId,
              fallbackReason: usesSupervisionConnection ? undefined : params.fallbackReason,
              degradedReason: usesSupervisionConnection ? undefined : params.degradedReason,
              runtimeContext: buildActiveContextEngineRuntimeContext(),
              transcriptReadFence: params.userTurnTranscriptRecorder?.getAdmissionReceipt(),
              prompt: params.prompt,
            })
          : { messages: historyState.messages, estimatedTokens: 0 };
      if (!assembled) {
        throw new Error("context engine assemble returned no result");
      }
      const reusedThreadId = decisionStartupBinding?.threadId;
      const recoveryTools = availableRecoveryTools();
      const history = await prepareCodexContextEngineHistory({
        assembled,
        runtimeParams,
        startupBinding: decisionStartupBinding,
        toolSpecs: toolBridge.specs,
        availableRecoveryTools: recoveryTools,
        onRecoveryGuidance: () => {
          turnHistoryRecovery = true;
        },
        hasContinuation: Boolean(params.continuation),
        continuationMessages: params.continuation?.messages,
        preserveToolPayload: preserveToolPayloads,
        projectionParams: {
          prompt: params.prompt,
          maxRenderedContextChars: codexContextProjectionMaxChars,
          prepareFileContext,
          currentUserTurnIdempotencyKey,
          currentUserMessage: admittedMessage,
          imageHistory,
          historyRecovery: hasHistoryRecoveryTools(recoveryTools),
        },
        historyTokenBudget: historyBudget?.tokenBudget,
        switchHistory: selectSwitchView,
        recordSwitch: (record) => {
          contextHandoff = record;
        },
        // A custom context engine owns what a reused thread receives.
        missedHistory:
          (activeContextEngine?.info.id ?? "legacy") === "legacy" && reusedThreadId
            ? (messages) =>
                selectCodexStaleBindingDelta(
                  messages,
                  {
                    threadId: reusedThreadId,
                    historyCoveredThrough: decisionStartupBinding?.historyCoveredThrough,
                  },
                  { toolResults: true },
                )
            : undefined,
        baseDeveloperInstructions,
        assertCurrent: assertProjectionCurrent,
      });
      const { projectionDecision, projection } = history;
      turnHistoryRecovery =
        !configuredContextBudget &&
        projectionDecision.project &&
        (projection.historyRecovery ?? false);
      const { contextEngineProjection } = history.promptState;
      preparedBootstrapProjection = history.preparedBootstrapProjection;
      contextEngineBootstrapPromptApplied = projectionDecision.project;
      contextImageGroups = projectionDecision.project ? (projection.imageGroups ?? []) : [];
      embeddedAgentLog.info("codex app-server context-engine projection decision", {
        sessionId: params.sessionId,
        sessionKey: contextSessionKey,
        engineId: activeContextEngine?.info.id,
        mode: contextEngineProjection?.mode ?? assembled.contextProjection?.mode ?? "per_turn",
        epoch: contextEngineProjection?.epoch,
        fingerprint: contextEngineProjection?.fingerprint,
        previousThreadId: decisionStartupBinding?.threadId,
        previousEpoch: decisionStartupBinding?.contextEngine?.projection?.epoch,
        previousFingerprint: decisionStartupBinding?.contextEngine?.projection?.fingerprint,
        projected: projectionDecision.project,
        reason: projectionDecision.reason,
        assembledMessages: assembled.messages.length,
        originalHistoryMessages: historyState.messages.length,
        projectedPromptChars: projection.promptText.length,
        developerInstructionAdditionChars: projection.developerInstructionAddition?.length ?? 0,
      });
      Object.assign(promptState, history.promptState);
      if (history.promptState.historyBootstrapItems !== undefined) {
        contextImageGroups = [];
      }
    } catch (assembleErr) {
      if (
        assembleErr instanceof CodexContextAttachmentError ||
        params.continuation ||
        params.pluginRuntimeRefreshMessages
      ) {
        throw assembleErr;
      }
      assertProjectionCurrent();
      embeddedAgentLog.warn("context engine assemble failed; using Codex baseline prompt", {
        error: formatErrorMessage(assembleErr),
      });
    }
  };
  const projectionStartupBinding = usesSelectedHistory
    ? resolveCodexProjectionStartupBinding({
        params,
        binding: mutable.startupBinding,
        nativeToolSurfaceEnabled: runtime.nativeToolSurfaceEnabled,
      })
    : undefined;
  let deferredHistoryRejection: CodexContextAttachmentError | undefined;
  if (usesSelectedHistory) {
    try {
      await applySelectedHistoryProjection(projectionStartupBinding);
    } catch (error) {
      if (!configuredContextBudget || !(error instanceof CodexContextAttachmentError)) {
        throw error;
      }
      deferredHistoryRejection = error;
    }
  }
  const { initialNativeThreadId } = connection;
  let nativeThreadAction: "started" | "resumed" | "forked" | undefined;
  const resolveContinuity = () =>
    resolveCodexPromptContinuity({
      initialNativeThreadId,
      nativeThreadAction,
      currentNativeThreadId: mutable.startupBinding?.threadId,
      historyIncluded:
        promptState.noEngineContinuityProjectionApplied || contextEngineBootstrapPromptApplied,
    });
  let reportedContinuity: ReturnType<typeof resolveContinuity> | undefined;
  const buildPromptFromCurrentInputs = () =>
    resolveAgentHarnessBeforePromptBuildResult({
      currentUserMessage:
        admittedMessage ?? (params.pluginRuntimeRefreshMessages ? "" : params.prompt),
      prompt: prependCurrentInboundContext(promptState.promptText, params.currentInboundContext),
      developerInstructions: {
        build: ({ hasToolRestrictions }) => {
          if (hasToolRestrictions) {
            throw new Error(
              "Codex app-server cannot enforce before_prompt_build toolsAllow; use the embedded or Copilot runtime for turn-scoped tool policy.",
            );
          }
          return promptState.developerInstructions;
        },
      },
      messages: historyState.messages,
      ctx: hookContext,
      bootstrapContextRunKind: params.bootstrapContextRunKind,
      toolAuthority: {
        fingerprint: params.toolAuthorityFingerprint,
        activeToolNames: availableToolNames,
        assertActive: connection.assertLegacyCurrent,
      },
      continuity: (reportedContinuity = resolveContinuity()),
      execContext: {
        execOverrides: params.execOverrides,
        bashElevated: params.bashElevated,
        toolNames: () => toolBridge.callableTools.map((tool) => tool.name),
      },
    });
  const applyFrozenPrompt = bindCodexFrozenPrompt(params);
  const decorateCodexTurnPromptText = (
    promptBuild: Parameters<typeof applyFrozenPrompt>[1],
    includeWorkspaceReferences = true,
  ) => {
    const promptBuildResult = applyFrozenPrompt(promptState.promptText, promptBuild);
    const turnPromptText = prependCodexOpenClawPromptContext(
      promptBuildResult.prompt,
      buildOpenClawPromptContext(includeWorkspaceReferences),
      {
        preservePromptWithoutContext:
          params.bootstrapContextMode === "lightweight" &&
          params.bootstrapContextRunKind === "cron",
      },
    );
    const projectedRanges = resolveCodexShiftedPromptRanges({
      ...promptBuildResult,
      turnPromptText,
      promptContextRange: promptState.promptContextRange,
    });
    const preservedRange =
      projectedRanges.inputRange ??
      resolveCodexDeliveryHintPreservedInputRange({
        prompt: promptBuildResult.prompt,
        promptInputRange: promptBuildResult.promptInputRange,
        decoratedPrompt: turnPromptText,
      });
    const imageOffset =
      projectedRanges.contextRange && promptState.promptContextRange
        ? projectedRanges.contextRange.start - promptState.promptContextRange.start
        : undefined;
    const inputLimit =
      CODEX_TURN_START_TEXT_INPUT_MAX_CHARS - (nativeHistoryProvenancePrefix?.length ?? 0);
    const requiredInputChars =
      turnPromptText.length -
      (projectedRanges.contextRange
        ? projectedRanges.contextRange.end - projectedRanges.contextRange.start
        : 0);
    const attachmentNote =
      inputAttachmentNote && requiredInputChars + inputAttachmentNote.length + 2 <= inputLimit
        ? inputAttachmentNote
        : undefined;
    const fitted = fitCodexProjectedContextForTurnStart({
      promptText: turnPromptText,
      maxChars: inputLimit - (attachmentNote ? attachmentNote.length + 2 : 0),
      contextRange: projectedRanges?.contextRange,
      requestRange: projectedRanges?.requestRange,
      preservedRange,
      imageGroups:
        imageOffset === undefined
          ? []
          : contextImageGroups.map((group) => ({
              images: group.images,
              start: group.start + imageOffset,
              end: group.end + imageOffset,
            })),
    });
    turnContextImageGroups = fitted.imageGroups ?? [];
    return attachmentNote ? `${fitted.promptText}\n\n${attachmentNote}` : fitted.promptText;
  };
  const firstPromptBuild = await buildPromptFromCurrentInputs();
  const turnState = {
    promptBuild: firstPromptBuild,
    codexTurnPromptText: decorateCodexTurnPromptText(firstPromptBuild),
  };
  let parentLocalEgress = false;
  let inferenceInstructions: string | undefined;
  let threadDeveloperInstructions: string | undefined;
  let baseInDeveloperCarrier = false;
  const buildRenderedCodexDeveloperInstructions = () =>
    joinPresentSections(
      renderCodexThreadPolicy(
        baseInDeveloperCarrier ? reportedOpenClawBaseInstructions : undefined,
        threadDeveloperInstructions ??
          joinPresentSections(
            inferenceInstructions !== undefined
              ? (turnState.promptBuild.threadDeveloperInstructions ??
                  turnState.promptBuild.developerInstructions)
              : turnState.promptBuild.developerInstructions,
            refreshableInstructions,
          ),
      ),
      inferenceInstructions ?? collaboration.developer_instructions ?? undefined,
    );
  let reportedOpenClawBaseInstructions = firstPromptBuild.systemPromptReplaced
    ? undefined
    : openClawBaseInstructions;
  const buildRenderedCodexInstructions = () =>
    joinPresentSections(
      baseInDeveloperCarrier ? undefined : reportedOpenClawBaseInstructions,
      buildRenderedCodexDeveloperInstructions(),
    );
  const rebuildCodexPromptBuildFromCurrentProjection = async (preserveInstructions = false) => {
    const nextPromptBuild = await buildPromptFromCurrentInputs();
    turnState.promptBuild = preserveInstructions
      ? {
          ...turnState.promptBuild,
          prompt: nextPromptBuild.prompt,
          promptInputRange: nextPromptBuild.promptInputRange,
        }
      : nextPromptBuild;
    turnState.codexTurnPromptText = decorateCodexTurnPromptText(nextPromptBuild);
  };
  if (configuredContextBudget && firstPromptBuild.systemPromptReplaced) {
    const hookPromptText = promptState.promptText;
    replacedSystemPromptForBudget = firstPromptBuild.developerInstructions;
    await applySelectedHistoryProjection(projectionStartupBinding);
    if (promptState.promptText !== hookPromptText) {
      await rebuildCodexPromptBuildFromCurrentProjection();
    }
  } else if (deferredHistoryRejection) {
    throw deferredHistoryRejection;
  }
  const applyResumeStaleBindingContinuityProjection = async (
    binding: NonNullable<typeof mutable.startupBinding>,
  ) => {
    const newerVisibleMessages = selectCodexStaleBindingDelta(
      projectCodexModelHistory(historyState.messages, admittedMessage),
      binding,
      { toolResults: preserveToolPayloads },
    );
    if (newerVisibleMessages.length === 0) {
      return false;
    }
    await applyContinuityProjection(newerVisibleMessages);
    return true;
  };
  let staleBindingContinuityForcedFreshStart = false;
  let inactiveThreadBootstrapBindingForcedFreshStart =
    connection.initialInactiveThreadBootstrapBindingForcedFreshStart;
  const precomputeNoContextEngineStaleBindingProjection = async () => {
    const binding = mutable.startupBinding;
    if (
      usesSelectedHistory ||
      params.continuation ||
      !binding?.threadId ||
      binding.pendingSupervisionBranch
    ) {
      return false;
    }
    if (isInactiveThreadBootstrapBinding(binding)) {
      inactiveThreadBootstrapBindingForcedFreshStart = true;
      return false;
    }
    return await applyResumeStaleBindingContinuityProjection(binding);
  };
  const applyThreadContinuityProjection = async (
    action: "started" | "resumed" | "forked",
    binding?: NonNullable<typeof mutable.startupBinding>,
  ) => {
    if (usesSelectedHistory) {
      if (configuredContextBudget !== undefined) {
        return false;
      }
      if (
        action !== "started" ||
        contextEngineBootstrapPromptApplied ||
        !preparedBootstrapProjection
      ) {
        return false;
      }
      const projection = await preparedBootstrapProjection();
      assertProjectionCurrent();
      turnHistoryRecovery = projection.historyRecovery ?? false;
      contextImageGroups = projection.imageGroups ?? [];
      promptState.promptText = projection.promptText;
      promptState.promptContextRange = projection.promptContextRange;
      contextEngineBootstrapPromptApplied = true;
      return true;
    }
    if (params.continuation) {
      await applyContinuityProjection(action === "started" ? undefined : []);
      return true;
    }
    if (
      !hasCodexContinuity(historyState.messages, action === "started") &&
      !params.pluginRuntimeRefreshMessages?.length
    ) {
      return false;
    }
    if (action === "resumed" && precomputedStaleBindingContinuityProjectionApplied) {
      return true;
    }
    if (action === "started" && staleBindingContinuityForcedFreshStart) {
      return true;
    }
    if (action === "started" && inactiveThreadBootstrapBindingForcedFreshStart) {
      return false;
    }
    if (action === "resumed" && binding) {
      return applyResumeStaleBindingContinuityProjection(binding);
    }
    if (action === "started") {
      await applyContinuityProjection();
      return true;
    }
    return false;
  };
  const applyNoContextEngineContinuityProjection = async (
    action: "started" | "resumed" | "forked",
    binding?: NonNullable<typeof mutable.startupBinding>,
  ) => {
    nativeThreadAction = action;
    return (
      (await applyThreadContinuityProjection(action, binding)) ||
      resolveContinuity().state !== reportedContinuity?.state
    );
  };
  const precomputedStaleBindingContinuityProjectionApplied =
    await precomputeNoContextEngineStaleBindingProjection();
  if (precomputedStaleBindingContinuityProjectionApplied) {
    await rebuildCodexPromptBuildFromCurrentProjection();
  }
  const rotateStartupBindingForProjectedTurn = async () => {
    const binding = mutable.startupBinding;
    if (!binding?.threadId) {
      return;
    }
    const previousThreadId = binding.threadId;
    const hadInactiveThreadBootstrapBinding = isInactiveThreadBootstrapBinding(binding);
    const startupBindingResolution = await rotateOversizedCodexAppServerStartupBinding({
      assertCurrent: connection.assertCurrent,
      authority: connection.authority,
      binding,
      bindingStore,
      identity: bindingIdentity,
      agentDir,
      codexHome: appServer.start.codexHome ?? appServer.start.env?.CODEX_HOME,
      config: params.config,
      contextEngineActive: Boolean(activeContextEngine),
      expectedSessionRuntimeOwnership: params.expectedSessionRuntimeOwnership,
      projectedTurnTokens: estimateCodexAppServerProjectedTurnTokens({
        prompt: turnState.codexTurnPromptText,
        developerInstructions: buildRenderedCodexDeveloperInstructions(),
      }),
    });
    mutable.startupBinding = startupBindingResolution.binding;
    mutable.startupContextTokens = startupBindingResolution.startupContextTokens;
    if (mutable.startupBinding?.threadId) {
      return;
    }
    inactiveThreadBootstrapBindingForcedFreshStart = hadInactiveThreadBootstrapBinding;
    staleBindingContinuityForcedFreshStart =
      precomputedStaleBindingContinuityProjectionApplied &&
      !inactiveThreadBootstrapBindingForcedFreshStart;
    if (staleBindingContinuityForcedFreshStart) {
      await applyContinuityProjection();
    }
    if (usesSelectedHistory) {
      promptState.contextEngineProjection = undefined;
      await applySelectedHistoryProjection(undefined);
    }
    await rebuildCodexPromptBuildFromCurrentProjection();
    embeddedAgentLog.info("codex app-server rebuilt turn prompt after native thread rotation", {
      sessionId: params.sessionId,
      sessionKey: contextSessionKey,
      previousThreadId,
      promptChars: turnState.codexTurnPromptText.length,
      developerInstructionChars: buildRenderedCodexDeveloperInstructions()?.length ?? 0,
    });
  };
  await rotateStartupBindingForProjectedTurn();
  let instructionSources: CodexAppServerThreadLifecycleBinding["preparedInstructionSources"];
  let instructionWorkspace = appServer.remoteWorkspaceRoot;
  let nativeModelContext: CodexNativeModelContext | undefined;
  let preparedProfile: PreparedCodexThreadPrompt["modelProfile"];
  let threadModel: ReturnType<typeof buildCodexThreadModelReport> | undefined;
  const buildSystemPromptReport = (omitWorkspaceReferences = false) =>
    buildCodexSystemPromptReport({
      attempt: params,
      sessionKey: contextSessionKey,
      workspaceDir: effectiveWorkspace,
      developerInstructions: buildRenderedCodexInstructions(),
      workspaceBootstrapContext,
      omitWorkspaceReferences,
      parentLocalEgress,
      skillsPrompt: skillsInstructions ? (params.skillsSnapshot?.prompt ?? "") : "",
      tools: toolBridge.availableSpecs,
      sourceTools: toolBridge.availableTools,
      nativeModelContext,
      threadModel,
      instructionSources,
      remoteWorkspace: instructionWorkspace
        ? {
            localWorkspaceRoot: connection.resolvedWorkspace,
            remoteWorkspaceRoot: instructionWorkspace,
          }
        : undefined,
    });
  const systemPromptReport = buildSystemPromptReport();
  let workspaceReferencesIncluded = true;
  return {
    context,
    get contextImageGroups() {
      return turnContextImageGroups;
    },
    get contextHandoff() {
      return contextHandoff;
    },
    nativeHistoryProvenancePrefix,
    historyRecoveryAvailable: () => {
      if (
        !turnHistoryRecovery ||
        (turnHistoryRecovery === "compact" && nativeThreadAction !== "started")
      ) {
        return false;
      }
      return historyRecovery() && turnHistoryRecovery;
    },
    turnState,
    refreshWorkspaceReferences: (include: boolean) => {
      turnState.codexTurnPromptText = decorateCodexTurnPromptText(turnState.promptBuild, include);
      if (include !== workspaceReferencesIncluded) {
        Object.assign(systemPromptReport, buildSystemPromptReport(!include));
        workspaceReferencesIncluded = include;
      }
    },
    setThreadDeveloperInstructions: (
      instructions: string,
      modelProfile: PreparedCodexThreadPrompt["modelProfile"],
    ) => {
      preparedProfile = modelProfile;
      threadModel = undefined;
      threadDeveloperInstructions = instructions;
      Object.assign(systemPromptReport, buildSystemPromptReport(!workspaceReferencesIncluded));
    },
    setInferenceInstructions: (instructions: string) => {
      inferenceInstructions = instructions;
      parentLocalEgress = !usesSupervisionConnection;
      Object.assign(systemPromptReport, buildSystemPromptReport(!workspaceReferencesIncluded));
    },
    adoptThreadBaseInstructions: (thread: CodexAppServerThreadLifecycleBinding) => {
      threadModel = buildCodexThreadModelReport(thread, preparedProfile);
      reportedOpenClawBaseInstructions = thread.preparedOpenClawBaseInstructions;
      instructionSources = thread.preparedInstructionSources;
      instructionWorkspace = sandbox?.enabled ? thread.cwd : appServer.remoteWorkspaceRoot;
      baseInDeveloperCarrier = hasAuthoredCodexBaseInstructions({
        nativeConfig: thread.preparedEffectiveConfig,
      });
      Object.assign(systemPromptReport, buildSystemPromptReport(!workspaceReferencesIncluded));
    },
    setNativeModelContext: (next: CodexNativeModelContext) => {
      nativeModelContext = next;
      Object.assign(systemPromptReport, buildSystemPromptReport(!workspaceReferencesIncluded));
    },
    buildRenderedCodexInstructions,
    rebuildCodexTurnPromptTextFromCurrentProjection: () =>
      rebuildCodexPromptBuildFromCurrentProjection(true),
    applyNoContextEngineContinuityProjection,
    systemPromptReport,
  };
}

export type CodexAttemptPrompt = Awaited<ReturnType<typeof prepareCodexAttemptPrompt>>;
