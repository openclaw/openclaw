import { resolveCompactionThreshold } from "@openclaw/ai/internal/shared";
import { resolveCompletionTokenReservation, resolveMaxTokensParam } from "@openclaw/ai/transports";
import { estimateStringTokenPressure } from "@openclaw/normalization-core/cjk-chars";
import { resolveAgentReasoningOption } from "../../../../packages/agent-core/src/reasoning.js";
import { savesMemoryNotes } from "../../../auto-reply/reply/memory-flush-plan.js";
import { scheduledNoticePrompt } from "../../../infra/scheduled-notice.js";
import { readRunOperatorAuthority } from "../../admitted-run-context.js";
import {
  mergeAgentRunAttemptTerminal,
  projectAgentRunAttemptTerminal,
  setAgentRunAttemptTerminalFailure,
  type AgentRunAttemptFailureSource,
} from "../../agent-run-terminal-outcome.js";
import { sanitizeCompactionReplayMessages } from "../../compaction-replay.js";
import type { FailoverError } from "../../failover/error.js";
import {
  buildAgentRunBlockedUserMessage,
  runBeforeAgentRunGate,
} from "../../harness/before-agent-run.js";
import { resolvePendingRuntimeContextReplay } from "../../internal-runtime-context.js";
import {
  noteServedRoute,
  promptCacheKeepWarmCandidateKey,
} from "../../prompt-cache-keep-warm-candidates.js";
import type { CompactionRequestBudget } from "../../sessions/compaction/preparation.types.js";
import {
  createCompactionRequestBudget,
  readCompactionOutputLimit,
  requiredReplyTokens,
} from "../../sessions/compaction/request-budget.js";
import {
  createFreshLlmBoundaryTokenEstimator,
  SAFETY_MARGIN,
} from "../../sessions/context-token-pressure.js";
import { withSessionManagerAppend } from "../../sessions/session-manager-append-admission.js";
import { buildAssistantMessage } from "../../stream-message-shared.js";
import { createUtilityCheckpointWriter } from "../../utility-checkpoint.js";
import { prepareGooglePromptCacheStreamFn } from "../google-prompt-cache.js";
import { log } from "../logger.js";
import { getProviderPromptState } from "../provider-prompt-state.js";
import { readAttemptAccount } from "../session-fork-request.js";
import {
  persistToolResultProjections,
  persistSessionSystemPrompt,
} from "../session-prompt-state.js";
import { resolveEmbeddedAgentApiKey } from "../stream-resolution.js";
import { createAbortableError, isOpenClawAbortableWrapper } from "./abortable.js";
import type { EmbeddedAttemptExecutionPhaseInput } from "./attempt-execution-types.js";
import {
  prepareEmbeddedAttemptPromptAssembly,
  prepareEmbeddedAttemptPromptContext,
} from "./attempt-prompt-build.js";
import { prepareEmbeddedAttemptPromptPreflight } from "./attempt-prompt-preflight.js";
import {
  handleEmbeddedAttemptPromptError,
  saveWithdrawnMail,
  submitEmbeddedAttemptPrompt,
} from "./attempt-prompt-submit.js";
import { observeEmbeddedAttemptPrompt } from "./attempt-prompt-support.js";
import type { PreparedStreamRuntime } from "./attempt-stream-runtime.types.js";
import { removeTrailingRequestBoundaryCompactedMessage } from "./attempt-transcript-helpers.js";
import { captureOverflowSystemPrompt } from "./context-recovery-state.js";
import { boundForkWorkingContext } from "./fork-working-context.js";
import { buildAttemptMemoryCheckpoint } from "./memory-checkpoint.js";
import { reportOmittedHistory } from "./omitted-history-notice.js";
import { sessionMessagesContainIdempotencyKey } from "./pre-persisted-user-turn.js";
import {
  estimateLlmBoundaryTokenPressure,
  resolvePersistedRequestAnchor,
} from "./preemptive-compaction.js";
import { promptImageSessionKey } from "./prompt-image-decisions.js";
import { prepareEmbeddedAttemptPromptExecution } from "./prompt-image-preparation.js";
import { createRequestBoundaryCompaction } from "./request-boundary-compaction.js";
import { RequestBoundaryCompactedSignal } from "./request-boundary-signal.js";
import { appendWorkspaceDependencyNotice } from "./runtime-context-prompt.js";

type PromptPreflightState = Parameters<typeof prepareEmbeddedAttemptPromptPreflight>[0]["state"];

export type EmbeddedAttemptPromptState = Pick<PromptPreflightState, "contextBudgetStatus"> & {
  requestBoundaryCompacted?: true;
  engineCompactionRequested?: true;
  boundarySummaryFailure?: FailoverError;
  finalPromptText?: string;
  yieldAborted: boolean;
};

export async function runEmbeddedAttemptPromptPhase(
  input: EmbeddedAttemptExecutionPhaseInput & { preparedStreamRuntime: PreparedStreamRuntime },
  promptState: EmbeddedAttemptPromptState,
): Promise<{ promptStartedAt: number; transcriptLeafId: string | null }> {
  const {
    attempt,
    activeContextEngine,
    isRawModelRun,
    prepared,
    preparedStreamRuntime,
    runAbortController,
  } = input;
  const { sessionRuntime, promptToolPolicy } = prepared;
  const {
    agentSession: {
      activeSession,
      compactionEnabled,
      hookRunner,
      setActiveSessionSystemPrompt,
      settingsManager,
    },
    boundary: {
      boundaryTimezone,
      includeBoundaryTimestamp,
      orphanRepair,
      setCurrentUserTimestampOverride,
    },
    cacheTrace,
    preparedUserTurnMessage,
    sessionManager,
    sessionPromptState,
    state: sessionRuntimeState,
    toolResultPromptProjectionState,
    trajectoryRecorder,
    transcriptPolicy: { supportsTurnInstructionReferences, preserveSignedThinkingBeforeCompaction },
    transport: { effectiveAgentTransport, effectiveExtraParams, streamStrategy },
  } = sessionRuntime;
  const { effectiveFsWorkspaceOnly, effectiveWorkspace, sandbox, sessionAgentId } = input.setup;
  const {
    history: {
      contextEnginePromptAuthority,
      unwindowedContextEngineMessagesForPrecheck,
      estimateFixedRequest,
    },
    promptActiveSession,
    stream: { stopAcceptingSteerMessages },
  } = preparedStreamRuntime;
  const { withOwnedTranscriptWrite } = input.sessionLock;
  const withTranscriptWrite = <T>(write: () => Promise<T>) =>
    withOwnedTranscriptWrite(() => withSessionManagerAppend(sessionManager, write));
  const { diagnosticTrace, runTrace } = input.diagnostics;
  const { systemPromptReport, runtimeInfo } = prepared.systemPrompt;
  let systemPromptText = sessionRuntimeState.systemPromptText;
  const toolSearchCompacted = prepared.toolCatalog.toolSearch.compacted;
  let skipPromptSubmission = false;
  let requestBoundaryCompacted = false;
  let engineCompactionRequested = false;
  const useRequestBoundary =
    (compactionEnabled || attempt.rejectedPrompt !== undefined) &&
    attempt.operation !== "settled-tool-finalization" &&
    attempt.trigger !== "memory";

  const setFailure = (error: unknown, source: AgentRunAttemptFailureSource | null) => {
    input.state.terminal = setAgentRunAttemptTerminalFailure(
      input.state.terminal,
      error !== null && error !== undefined ? { error, source: source ?? "prompt" } : null,
    );
  };
  const publishDispatchState = (state: PromptPreflightState) => {
    skipPromptSubmission = state.skipPromptSubmission;
    promptState.contextBudgetStatus = state.contextBudgetStatus;
    setFailure(state.promptError, state.promptErrorSource);
  };

  const promptStartedAt = Date.now();

  let transcriptLeafId: string | null = null;
  try {
    if (attempt.inputAlreadyDelivered) {
      runAbortController.signal.throwIfAborted();
      input.sessionLock.ownedTranscriptWriteContext.assertCommitAllowed?.();
      return { promptStartedAt, transcriptLeafId };
    }
    const shouldBoundForkHistory =
      preparedStreamRuntime.history.explicitChatFork || attempt.sessionForkRequest?.recentHistory;
    const contextWindowTokens = attempt.contextTokenBudget ?? attempt.model.contextWindow;
    let clientHistory = "";
    const recorder = attempt.userTurnTranscriptRecorder;
    if (
      attempt.clientConversation &&
      contextWindowTokens !== undefined &&
      !shouldBoundForkHistory &&
      !activeContextEngine?.info.ownsCompaction &&
      (!useRequestBoundary ||
        !promptToolPolicy.hasBaselineTools() ||
        resolvePersistedRequestAnchor(activeSession.messages, attempt.model)) &&
      preparedUserTurnMessage?.content === attempt.prompt &&
      recorder?.replaceTextBeforePersistence &&
      !recorder.hasPersisted() &&
      !recorder.getPendingInputMessage?.()
    ) {
      const { resolveContinuedUserMessage } = await import("../../../gateway/agent-prompt.js");
      const current = resolveContinuedUserMessage(
        attempt.clientConversation,
        activeSession.messages,
      );
      const request = { messages: activeSession.messages, prompt: attempt.prompt };
      const needsHistoryForCompaction =
        current !== undefined &&
        useRequestBoundary &&
        Math.max(
          estimateLlmBoundaryTokenPressure({ ...request, model: attempt.model }),
          createFreshLlmBoundaryTokenEstimator({
            fixedTokenPressure: estimateFixedRequest({
              systemPrompt: systemPromptText,
              tools: activeSession.agent.state.tools,
            }),
          })({ ...request, imageCount: attempt.images?.length }),
        ) >=
          resolveCompactionThreshold({
            contextWindowTokens,
            reserveTokensFloor: settingsManager.getCompactionReserveTokens(),
          });
      if (current !== undefined && !needsHistoryForCompaction) {
        clientHistory = attempt.prompt.slice(0, attempt.prompt.length - current.length);
        recorder.replaceTextBeforePersistence(current);
        preparedUserTurnMessage.content = current;
        attempt.transcriptPrompt = current;
        attempt.prompt = current;
      }
    }
    const promptAssembly = await prepareEmbeddedAttemptPromptAssembly({
      attempt,
      activeSession,
      sessionManager,
      hookRunner,
      hookAgentId: sessionAgentId,
      diagnosticTrace,
      isRawModelRun,
      ...(orphanRepair ? { orphanRepair } : {}),
      sessionAgentId,
      runtimeModel: attempt.blindPrompt ? undefined : runtimeInfo.model,
      systemPromptText,
      permissionNotice: prepared.systemPrompt.permissionNotice,
      pinnedSystemPrompt: sessionRuntime.pinnedSystemPrompt,
      runAbortSignal: input.runAbortController.signal,
      getPluginToolRoutes: () => promptToolPolicy.current.getPluginToolRoutes(),
      workspaceMemoryPath: prepared.bootstrap.workspaceMemoryPath,
      projectMemoryBudget: prepared.systemPrompt.projectMemoryBudget,
      hasBaselineTools: promptToolPolicy.hasBaselineTools,
      setActiveSessionSystemPrompt,
      applyPromptBuildToolsAllow: (toolsAllow) =>
        promptToolPolicy.apply(toolsAllow).callableToolNames,
      registerSystemPromptTransform: prepared.systemPrompt.registerSystemPromptTransform,
      prepareSystemPrompt: async (currentSystemPrompt) => {
        const refresh = await prepared.systemPrompt.prepareToolPrompt?.(
          promptToolPolicy.current.effectiveTools,
        );
        return refresh ? refresh(currentSystemPrompt) : currentSystemPrompt;
      },
    });
    input.setup.prepStages.mark("prompt-build");
    systemPromptText = sessionRuntimeState.systemPromptText;
    if (prepared.toolCatalog.emptyExplicitToolAllowlistError) {
      setFailure(prepared.toolCatalog.emptyExplicitToolAllowlistError, "precheck");
      skipPromptSubmission = true;
      log.warn(`[tools] ${prepared.toolCatalog.emptyExplicitToolAllowlistError.message}`);
    }
    const { hookCtx, promptBuildPrependContext, promptBuildAppendContext } = promptAssembly;
    transcriptLeafId = promptAssembly.transcriptLeafId;
    const currentInboundContext = isRawModelRun
      ? attempt.currentInboundContext
      : await appendWorkspaceDependencyNotice(attempt.currentInboundContext, sandbox);

    const promptContext = await prepareEmbeddedAttemptPromptContext({
      sandboxAvailable: sandbox?.enabled === true,
      supportsTurnInstructionReferences,
      sessionVersion: sessionManager.getHeader()?.version,
      attempt:
        currentInboundContext === attempt.currentInboundContext
          ? attempt
          : { ...attempt, currentInboundContext },
      systemPromptRuntimeContextFragments: prepared.systemPrompt.runtimeContextFragments,
      mcpDiagnostics: prepared.bundleTools.bundleMcpRuntime?.diagnostics,
      capabilityToolNames: prepared.systemPrompt.promptCapabilityToolNames,
      messages: activeSession.messages,
      ...(preparedStreamRuntime.history.projectedHistory ? { projectedHistory: true } : {}),
      prompt: promptAssembly,
      replaceSessionMessages: (messages) => {
        activeSession.agent.state.messages = messages;
      },
      ...(boundaryTimezone ? { boundaryTimezone } : {}),
      includeBoundaryTimestamp,
      isRawModelRun,
      ...(preparedUserTurnMessage ? { preparedUserTurnMessage } : {}),
      sessionAgentId,
      ...(systemPromptReport ? { systemPromptReport } : {}),
      systemPromptText,
      toolResultPromptProjectionState,
    });
    input.setup.prepStages.mark("prompt-context");
    if (runAbortController.signal.aborted) {
      throw createAbortableError(runAbortController.signal);
    }
    promptAssembly.assertHostActive?.();
    const { promptForModel, systemPromptForHook } = promptContext;
    sessionRuntimeState.prePromptMessageCount = promptContext.prePromptMessageCount;
    setCurrentUserTimestampOverride(promptContext.currentUserTimestampOverride);
    const imageResult = await prepareEmbeddedAttemptPromptExecution({
      mediaOwnerAgentId: sessionAgentId,
      effectiveFsWorkspaceOnly,
      effectiveWorkspace,
      sandbox,
      attempt,
      prompt: clientHistory + promptContext.promptSubmission.prompt,
      skipPromptSubmission,
      signal: runAbortController.signal,
    });
    runAbortController.signal.throwIfAborted();
    promptAssembly.assertHostActive?.();
    if (!skipPromptSubmission && attempt.operation !== "settled-tool-finalization") {
      if (hookRunner?.hasHooks("before_agent_run", hookCtx)) {
        await scheduledNoticePrompt(attempt.runId)?.();
      }
      const block = await runBeforeAgentRunGate(
        hookRunner,
        {
          prompt: promptForModel,
          images: imageResult.images,
          systemPrompt: systemPromptForHook,
          messages: promptContext.hookMessagesForCurrentPrompt,
          channelId: hookCtx.channelId,
          accountId: attempt.agentAccountId,
          senderId: attempt.senderId ?? undefined,
          senderIsOwner: attempt.senderIsOwner,
        },
        hookCtx,
      );
      if (block) {
        const redactedUserMessage = buildAgentRunBlockedUserMessage(attempt.runId, block);
        if (
          !sessionMessagesContainIdempotencyKey(
            activeSession.messages,
            redactedUserMessage.idempotencyKey,
          )
        ) {
          try {
            await withOwnedTranscriptWrite(() =>
              withSessionManagerAppend(sessionManager, async () => {
                await sessionManager.appendMessageAsync(redactedUserMessage);
                sessionManager.flushPendingPersistence();
              }),
            );
            activeSession.agent.state.messages = sanitizeCompactionReplayMessages(
              sessionManager.buildSessionContext().messages,
              { preserveSignedThinking: preserveSignedThinkingBeforeCompaction },
            );
          } catch (err) {
            log.warn(
              `before_agent_run block: failed to persist redacted user message: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
        input.state.beforeAgentRunBlockedBy = block.blockedBy;
        setFailure(new Error(block.message), "hook:before_agent_run");
        skipPromptSubmission = true;
      }
    }

    const memory = attempt.completionCheck?.memoryScribe;
    if (
      !skipPromptSubmission &&
      memory?.sources &&
      attempt.operation !== "settled-tool-finalization"
    ) {
      await attempt.userTurnTranscriptRecorder?.persistApproved({ cwd: effectiveWorkspace });
      const { text, transcriptUsage } = await memory.runSelected({
        tools: promptToolPolicy.current.effectiveTools,
        instructions: attempt.userTurnTranscriptRecorder?.message?.content,
        config: attempt.config,
        agentId: sessionAgentId,
        provider: attempt.provider,
        model: attempt.modelId,
        agentHarnessRuntimeOverride: attempt.agentHarnessRuntimeOverride,
        authProfileId: attempt.authProfileId,
        operatorAuthority: readRunOperatorAuthority(attempt),
        abortSignal: runAbortController.signal,
        assertCurrent: promptAssembly.assertHostActive,
        timeoutMs: attempt.timeoutMs,
      });
      const assistant = buildAssistantMessage({
        model: attempt.model,
        content: [{ type: "text", text }],
        stopReason: "stop",
        usage: transcriptUsage,
      });
      await withTranscriptWrite(async () => {
        runAbortController.signal.throwIfAborted();
        promptAssembly.assertHostActive?.();
        await sessionManager.appendMessageAsync(assistant);
        sessionManager.flushPendingPersistence();
      });
      sessionRuntimeState.prePromptMessageCount = activeSession.messages.length;
      activeSession.agent.state.messages.push(assistant);
      preparedStreamRuntime.stream.subscription.assistantTexts.push(text);
      promptState.finalPromptText = promptContext.promptForSession;
      return { promptStartedAt, transcriptLeafId };
    }

    if (!skipPromptSubmission) {
      const { resolvedApiKey } = attempt;
      const googlePromptCacheStreamFn = await prepareGooglePromptCacheStreamFn({
        apiKey: await resolveEmbeddedAgentApiKey({
          provider: attempt.provider,
          resolvedApiKey,
          authStorage: attempt.authStorage,
        }),
        extraParams: effectiveExtraParams,
        model: attempt.model,
        modelId: attempt.modelId,
        provider: attempt.provider,
        sessionManager: {
          appendCustomEntryAsync: async (customType, data) => {
            await withTranscriptWrite(async () => {
              runAbortController.signal.throwIfAborted();
              await sessionManager.appendCustomEntryAsync(customType, data);
            });
          },
          getEntries: () => sessionManager.getEntries(),
        },
        signal: runAbortController.signal,
        streamFn: activeSession.agent.streamFn,
      });
      if (googlePromptCacheStreamFn) {
        activeSession.agent.streamFn = googlePromptCacheStreamFn;
      }
    }

    const prepareNotice = scheduledNoticePrompt(attempt.runId);
    let noticeHandoff: Promise<void> | undefined;
    const reserveTokens = settingsManager.getCompactionReserveTokens();
    const terminal = projectAgentRunAttemptTerminal(input.state.terminal);
    let state: PromptPreflightState = {
      contextBudgetStatus: promptState.contextBudgetStatus,
      promptError: terminal.promptError,
      promptErrorSource: terminal.promptErrorSource,
      skipPromptSubmission: observeEmbeddedAttemptPrompt({
        ...promptContext,
        cacheTrace,
        diagnosticTrace,
        hookAgentId: sessionAgentId,
        hookRunner:
          prepareNotice && hookRunner
            ? {
                hasHooks: hookRunner.hasHooks,
                runLlmInput(event, context) {
                  noticeHandoff = prepareNotice();
                  return noticeHandoff.then(
                    () => hookRunner.runLlmInput(event, context),
                    () => undefined,
                  );
                },
              }
            : hookRunner,
        isRawModelRun,
        runTrace,
        streamStrategy,
        systemPromptText,
        toolSearchCompacted,
        trajectoryRecorder,
        transport: effectiveAgentTransport,
        effectiveTools: promptToolPolicy.current.effectiveTools,
        tools: promptToolPolicy.current.tools,
        uncompactedEffectiveTools: promptToolPolicy.current.uncompactedEffectiveTools,
        attempt,
        imageCount: imageResult.images.length,
        reserveTokens,
        sessionMessages: activeSession.messages,
        skipPromptSubmission,
        transcriptLeafId,
      }).skipPromptSubmission,
    };
    if (noticeHandoff) {
      await noticeHandoff;
    }
    publishDispatchState(state);

    const fixedTokenPressure = state.skipPromptSubmission
      ? undefined
      : estimateFixedRequest({
          systemPrompt: promptContext.systemPromptForHook,
          tools: activeSession.agent.state.tools,
        });
    let compactionRequestBudget: CompactionRequestBudget | undefined;
    let copiedHistoryBounded = false;
    if (!state.skipPromptSubmission) {
      const userTurnRecorder = attempt.userTurnTranscriptRecorder;
      const pendingUserIdempotencyKey =
        attempt.skipPreparedUserTurnMessage !== true && userTurnRecorder?.hasPersisted() === true
          ? (userTurnRecorder.getPersistedMessage?.() ?? userTurnRecorder.message)?.idempotencyKey
          : undefined;
      const foregroundBudget = {
        contextWindow: promptContext.contextTokenBudget,
        reserveTokens,
      };
      const pendingContextMessages = promptContext.runtimeContextMessageForCurrentTurn
        ? [promptContext.runtimeContextMessageForCurrentTurn]
        : [];
      compactionRequestBudget = createCompactionRequestBudget({
        ...foregroundBudget,
        fixedTokenPressure,
        systemPrompt: promptContext.systemPromptForHook,
        tools: activeSession.agent.state.tools,
        pendingPrompt: promptContext.llmBoundaryPromptForPrecheck,
        pendingImageCount: imageResult.images.length,
        pendingQueuedContextMessages: resolvePendingRuntimeContextReplay({
          messages: activeSession.messages,
          pendingContextMessages,
          persistedUserIdempotencyKey: pendingUserIdempotencyKey,
        }).pendingContextMessages,
        pendingAdditivePrompt: promptContext.isDispatchedCanonicalFallback
          ? undefined
          : [promptBuildPrependContext, promptBuildAppendContext].filter(Boolean).join("\n\n"),
        pendingUserIdempotencyKey,
      });
      attempt.onCompactionRequestBudget?.(
        compactionRequestBudget,
        promptAssembly.hasSystemPromptHook
          ? captureOverflowSystemPrompt(
              attempt.model,
              attempt.authProfileId,
              promptContext.systemPromptForHook,
            )
          : undefined,
      );
      if (
        shouldBoundForkHistory ||
        (attempt.trigger === "memory" && attempt.sessionPersistence === "detached")
      ) {
        const explicitMaxTokens = resolveMaxTokensParam(effectiveExtraParams);
        const reasoning = resolveAgentReasoningOption(
          attempt.model,
          activeSession.agent.state.thinkingLevel,
        );
        const transportOutput = readCompactionOutputLimit(
          await sessionRuntime.transport.resolveOutputTokens?.(attempt.model, {
            maxTokens: explicitMaxTokens,
            reasoning,
            thinkingBudgets: activeSession.agent.thinkingBudgets,
            hasTools: activeSession.agent.state.tools.length > 0,
          }),
        );
        const transportWindow = Math.min(
          compactionRequestBudget.contextWindow,
          transportOutput.contextWindow ?? Number.POSITIVE_INFINITY,
        );
        const outputTokens =
          requiredReplyTokens(transportWindow, transportOutput) ??
          resolveCompletionTokenReservation(
            attempt.model,
            Math.min(attempt.model.maxTokens, explicitMaxTokens ?? attempt.model.maxTokens),
            reasoning,
          );
        const detachedMemoryFlush =
          attempt.trigger === "memory" && attempt.sessionPersistence === "detached";
        const copiedHistoryBudget = {
          ...compactionRequestBudget,
          contextWindow: transportWindow,
          fixedTokens: compactionRequestBudget.fixedTokens + transportOutput.additionalInputTokens,
          ...(detachedMemoryFlush ? { reserveTokens: 0 } : {}),
        };
        let history = activeSession.messages;
        for (;;) {
          const bounded = boundForkWorkingContext(
            history,
            copiedHistoryBudget,
            outputTokens,
            promptContext.previewHistoryForCurrentPrompt(history),
          );
          if (bounded === history || bounded.length >= history.length) {
            break;
          }
          history = bounded;
        }
        if (history !== activeSession.messages) {
          copiedHistoryBounded = true;
          activeSession.agent.state.messages = history;
          sessionRuntimeState.prePromptMessageCount = history.length;
          promptContext.hookMessagesForCurrentPrompt = promptContext.projectHistoryForCurrentPrompt(
            [...history, ...pendingContextMessages],
          );
        }
      }
    }

    state = await prepareEmbeddedAttemptPromptPreflight({
      contextEnginePromptAuthority: copiedHistoryBounded
        ? "assembled"
        : contextEnginePromptAuthority,
      includeBoundaryTimestamp,
      ...(boundaryTimezone ? { timezone: boundaryTimezone } : {}),
      ...(unwindowedContextEngineMessagesForPrecheck
        ? { unwindowedContextEngineMessagesForPrecheck }
        : {}),
      attempt,
      contextTokenBudget: promptContext.contextTokenBudget,
      hookMessagesForCurrentPrompt: promptContext.hookMessagesForCurrentPrompt,
      promptForPrecheck: promptContext.llmBoundaryPromptForPrecheck,
      fixedTokenPressure,
      reserveTokens,
      sessionMessageCount: activeSession.messages.length,
      state,
      systemPrompt: promptContext.systemPromptForHook,
      toolResultMaxChars: promptContext.promptToolResultMaxChars,
      toolSchemaTokens: fixedTokenPressure
        ? Math.ceil(fixedTokenPressure.toolTokens * SAFETY_MARGIN)
        : undefined,
    });
    promptContext.hookMessagesForCurrentPrompt = [];
    input.setup.prepStages.mark("compaction-preflight");
    publishDispatchState(state);

    if (!state.skipPromptSubmission) {
      const readCurrentSpeed = () =>
        typeof attempt.fastMode === "function" ? attempt.fastMode() : attempt.fastMode;
      let lastRequestSpeed: ReturnType<typeof readCurrentSpeed>;
      const readRequestSpeed = () => lastRequestSpeed ?? readCurrentSpeed();
      const beforeBoundaryCompaction = useRequestBoundary
        ? buildAttemptMemoryCheckpoint(
            attempt,
            promptContext.contextTokenBudget,
            runAbortController.signal,
            readRequestSpeed,
          )
        : undefined;
      await submitEmbeddedAttemptPrompt({
        beforePrompt: prepareNotice,
        onForegroundRequest: () => {
          lastRequestSpeed = readCurrentSpeed();
        },
        ...(promptBuildAppendContext ? { appendContext: promptBuildAppendContext } : {}),
        attempt,
        registration: preparedStreamRuntime.stream.registration,
        activeSession,
        contextTokenBudget: promptContext.contextTokenBudget,
        ...(useRequestBoundary
          ? {
              compactBeforeRequest: createRequestBoundaryCompaction({
                session: activeSession,
                engineRequest: activeContextEngine?.info.ownsCompaction
                  ? {
                      owner: activeContextEngine,
                      compactionRequested: sessionRuntime.contextGuards.engineRequestedCompaction,
                      onRequested: () => {
                        requestBoundaryCompacted = true;
                        engineCompactionRequested = true;
                      },
                    }
                  : undefined,
                contextTokenBudget: promptContext.contextTokenBudget,
                reserveTokens,
                clientHistoryTokens: estimateStringTokenPressure(clientHistory),
                maxOutputTokens: resolveMaxTokensParam(effectiveExtraParams),
                resolveOutputTokens: sessionRuntime.transport.resolveOutputTokens,
                runId: attempt.runId,
                isToolBoundarySafe: () => preparedStreamRuntime.isToolBoundarySafe?.() ?? false,
                imageSessionKey: promptImageSessionKey(attempt),
                projectedHistory: preparedStreamRuntime.history.projectedHistory === true,
                modelSwitch: preparedStreamRuntime.history.modelSwitch,
                shortenedHistory:
                  copiedHistoryBounded ||
                  preparedStreamRuntime.history.windowedHistory === true ||
                  preparedStreamRuntime.history.historyShortened === true,
                discardsHistory: attempt.sessionForkRequest !== undefined,
                timeoutMs: input.sessionLock.compactionTimeoutMs,
                turnSignal: attempt.abortSignal,
                createLateSummaryWriter: () =>
                  createUtilityCheckpointWriter({
                    config: attempt.config,
                    agentId: sessionAgentId,
                    route: {
                      provider: attempt.provider,
                      model: attempt.modelId,
                      authProfileId: attempt.authProfileId,
                    },
                    timeoutMs: input.sessionLock.compactionTimeoutMs,
                    lastingFacts: savesMemoryNotes({
                      cfg: attempt.config,
                      contextWindowTokens: promptContext.contextTokenBudget,
                      sessionKey: attempt.sessionKey,
                      writable: !sandbox?.enabled || sandbox.workspaceAccess === "rw",
                    }),
                    operatorAuthority: readRunOperatorAuthority(attempt),
                    assertCurrent: promptAssembly.assertHostActive,
                  }),
                authProfileId: attempt.runtimePlan?.auth.forwardedAuthProfileId,
                ...(beforeBoundaryCompaction ? { beforeBoundaryCompaction } : {}),
                ...(attempt.sessionKey
                  ? {
                      hookContext: {
                        hookRunner,
                        sessionId: attempt.sessionId,
                        sessionKey: attempt.sessionKey,
                        sessionAgentId,
                        workspaceDir: effectiveWorkspace,
                        messageProvider: attempt.messageProvider,
                        onHookMessages: async ({ phase, messages }) => {
                          const visible = messages.filter((message) => message.trim());
                          if (visible.length) {
                            await attempt.onAgentEvent?.({
                              stream: "compaction",
                              data: {
                                phase: phase === "before" ? "start" : "end",
                                ...(phase === "after" ? { completed: true } : {}),
                                messages: visible,
                              },
                              sessionKey: attempt.sessionKey,
                            });
                          }
                        },
                      },
                    }
                  : {}),
                postCompaction: {
                  config: attempt.config,
                  sessionKey: attempt.sessionKey,
                  sessionId: attempt.sessionId,
                  agentId: sessionAgentId,
                  memoryAudience: attempt.memoryAudience,
                  sandboxed: sandbox?.enabled === true,
                  sessionFile: attempt.sessionFile,
                },
                assertActive: () => {
                  runAbortController.signal.throwIfAborted();
                  promptAssembly.assertHostActive?.();
                },
                withTranscriptWrite,
                onCompacted: () => {
                  requestBoundaryCompacted = true;
                },
                holdCompactionReadiness: () => {
                  const operation = attempt.replyOperation;
                  if (operation?.phase !== "running") {
                    return undefined;
                  }
                  const releaseReadiness = operation.holdBackendReadiness();
                  return () => {
                    if (!requestBoundaryCompacted) {
                      releaseReadiness();
                    }
                  };
                },
                onHistoryOmitted: () => reportOmittedHistory(attempt),
                rejectedPrompt: attempt.rejectedPrompt,
                ...(attempt.summaryFallback
                  ? {
                      onFallbackRequested: (failure: FailoverError) => {
                        requestBoundaryCompacted = true;
                        promptState.boundarySummaryFailure = failure;
                      },
                      ...(attempt.summaryFallback.handOff
                        ? { summaryHandOff: attempt.summaryFallback.handOff }
                        : {}),
                    }
                  : {}),
              }),
            }
          : {}),
        prepareRequestTokenPressure: (context, foregroundModel) => {
          const pressure = estimateFixedRequest(context);
          // A nested checkpoint also needs pressure, but must not replace the
          // foreground request used for overflow recovery.
          if (foregroundModel && !activeSession.isCompacting) {
            attempt.onCompactionRequestBudget?.(
              createCompactionRequestBudget({
                contextWindow: promptContext.contextTokenBudget,
                reserveTokens,
                fixedTokenPressure: pressure,
              }),
              promptAssembly.hasSystemPromptHook
                ? captureOverflowSystemPrompt(
                    foregroundModel,
                    attempt.authProfileId,
                    context.systemPrompt,
                  )
                : undefined,
            );
          }
          return pressure;
        },
        onModelRequest: preparedStreamRuntime.cache.onModelRequest,
        measureRequestBoundaryCompaction: preparedStreamRuntime.measureRequestBoundaryCompaction,
        recordPrepWait: input.setup.recordPrepWait,
        startProviderRequestPreparation: preparedStreamRuntime.startProviderRequestPreparation,
        normalizeToolCallIds: preparedStreamRuntime.normalizeToolCallIds,
        images: imageResult.images,
        modelPrompt: promptContext.promptForModel,
        onFinalPromptText: (prompt) => {
          promptState.finalPromptText = prompt;
        },
        assertHostActive: promptAssembly.assertHostActive,
        withTranscriptWrite,
        getUserTranscriptContexts: sessionRuntime.boundary.getUserTranscriptContexts,
        ...(preparedStreamRuntime.history.handoffRecord && {
          contextHandoff: {
            record: preparedStreamRuntime.history.handoffRecord,
            runId: attempt.runId,
          },
        }),
        persistToolResultProjections: async () => {
          if (
            !isRawModelRun &&
            (sessionRuntime.prepareSystemPromptUpdate ||
              sessionPromptState.pendingToolSurface ||
              sessionPromptState.usageRanking?.snapshot !==
                sessionPromptState.persistedUsageRanking ||
              toolResultPromptProjectionState.frozen.size > 0)
          ) {
            await withTranscriptWrite(async () => {
              runAbortController.signal.throwIfAborted();
              await persistToolResultProjections(
                toolResultPromptProjectionState,
                (customType, data) => sessionManager.appendCustomEntryAsync(customType, data),
              );
              await persistSessionSystemPrompt(sessionPromptState, (customType, data) =>
                sessionManager.appendCustomEntryAsync(customType, data),
              );
            });
          }
        },
        ...(promptBuildPrependContext ? { prependContext: promptBuildPrependContext } : {}),
        ...(promptContext.runtimeContextMessageForCurrentTurn
          ? { runtimeContextMessage: promptContext.runtimeContextMessageForCurrentTurn }
          : {}),
        runtimeOnly: promptContext.promptSubmission.runtimeOnly === true,
        setNextUserMessagePersistence: sessionManager.setNextUserMessagePersistence,
        systemPrompt: promptContext.systemPromptForHook,
        toolResultAggregateMaxChars: promptContext.promptToolResultAggregateMaxChars,
        toolResultMaxChars: promptContext.promptToolResultMaxChars,
        transcriptPrompt: promptContext.promptForSession,
        promptActiveSession,
        toolResultPromptProjectionState,
        trajectoryRecorder,
      });
      if (useRequestBoundary && attempt.sessionKey && !attempt.sessionForkRequest) {
        noteServedRoute(
          promptCacheKeepWarmCandidateKey(sessionAgentId, attempt.sessionKey),
          {
            provider: attempt.provider,
            model: attempt.modelId,
            fastMode: readRequestSpeed(),
            ...readAttemptAccount(attempt),
          },
          Date.now(),
        );
      }
    }
    publishDispatchState(state);
  } catch (error) {
    const promptErrorOutcome = await handleEmbeddedAttemptPromptError({
      activeSession,
      attempt,
      error,
      withdrawnMail: preparedStreamRuntime.stream.withdrawnMail,
      markYieldAborted: () => {
        promptState.yieldAborted = true;
        input.state.terminal = mergeAgentRunAttemptTerminal(input.state.terminal, {
          kind: "aborted",
          source: "yield_cleanup",
        });
      },
      withOwnedTranscriptWrite,
      ...input.lifecycle.readYieldState(),
    });
    if (
      promptErrorOutcome.promptFailure &&
      !(
        projectAgentRunAttemptTerminal(input.state.terminal).timedOutByRunBudget &&
        isOpenClawAbortableWrapper(promptErrorOutcome.promptFailure.error) &&
        promptErrorOutcome.promptFailure.error instanceof Error &&
        promptErrorOutcome.promptFailure.error.cause === runAbortController.signal.reason
      )
    ) {
      setFailure(promptErrorOutcome.promptFailure.error, promptErrorOutcome.promptFailure.source);
    }
  } finally {
    stopAcceptingSteerMessages();
  }

  if (requestBoundaryCompacted) {
    await withTranscriptWrite(async () => {
      await removeTrailingRequestBoundaryCompactedMessage({ activeSession, sessionManager });
      if (!runAbortController.signal.aborted) {
        await saveWithdrawnMail(activeSession, preparedStreamRuntime.stream.withdrawnMail);
      }
    });
    promptState.requestBoundaryCompacted = true;
    if (engineCompactionRequested) {
      promptState.engineCompactionRequested = true;
    }
    setFailure(new RequestBoundaryCompactedSignal(), "precheck");
  }
  const { policyDenial } = getProviderPromptState(attempt.runId);
  if (policyDenial) {
    setFailure(policyDenial, "prompt");
  }

  return { promptStartedAt, transcriptLeafId };
}
