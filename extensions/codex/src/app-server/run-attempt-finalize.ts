import {
  checkPluginRuntimeRefreshPending,
  reportAgentHarnessUnconsumedUserInput,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  buildEmbeddedForegroundPromptContext,
  embeddedAgentLog,
  formatErrorMessage,
  runAgentHarnessLlmOutputHook,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createNativeSessionBindingScope } from "openclaw/plugin-sdk/agent-harness-session-runtime";
import { appendSessionYieldContext } from "openclaw/plugin-sdk/session-transcript-runtime";
import { classifyCodexModelCallFailureKind } from "./attempt-diagnostics.js";
import {
  buildCodexAppServerPromptTimeoutOutcome,
  collectTerminalAssistantText,
  isInvalidCodexImagePayloadError,
  resolveCodexAppServerReplayBlockedReason,
} from "./attempt-results.js";
import { attemptTerminal, type EmbeddedRunAttemptResult } from "./attempt-terminal.js";
import { buildCodexContinuityCalibration } from "./context-engine-projection.js";
import { isCodexDynamicToolCallable } from "./dynamic-tool-availability.js";
import { applyCodexAssistantTerminalOutcome } from "./event-projector-assistant-message.js";
import { flattenCodexDynamicToolFunctions } from "./protocol.js";
import { readCodexRateLimitsRevision, readRecentCodexRateLimits } from "./rate-limit-cache.js";
import type { CodexAttemptActiveTurn } from "./run-attempt-active-turn.js";
import type { CodexAttemptLifecycleController } from "./run-attempt-lifecycle-controller.js";
import {
  emitCodexAppServerEvent,
  runCodexAgentEndHook,
  shouldKeepCodexSharedAbortOpen,
} from "./run-attempt-lifecycle.js";
import type { CodexAttemptNotificationController } from "./run-attempt-notification-controller.js";
import { settleReplyMedia } from "./run-attempt-reply-media.js";
import { beginCodexAttemptSettlement } from "./run-attempt-settlement.js";
import type { StartedCodexAttemptResources } from "./run-attempt-start.js";
import {
  canClearCodexBindingForRecovery,
  clearCodexBindingAfterInvalidImagePayload,
  retireCodexTransportAfterFailure,
  shouldUseFreshCodexThreadAfterContextOverflow,
} from "./run-attempt-state.js";
import type { prepareCodexAttemptTurnRequest } from "./run-attempt-turn-request.js";
import type { CodexAttemptTurnState } from "./run-attempt-turn-state.js";
import { clearCodexBindingForClient } from "./session-binding.js";
import { captureCodexSettledTurnFinalizationContext } from "./settled-turn-context.js";
import { normalizeCodexTrajectoryError, recordCodexTrajectoryCompletion } from "./trajectory.js";
import {
  buildCodexMirrorDedupeIdentity,
  buildCodexMirrorIdempotencyKey,
} from "./transcript-mirror-attestation.js";
import { codexTranscriptMirrorRuntime } from "./transcript-mirror.js";
import { readMirrorIdentity } from "./upstream-prompt-provenance.js";
import {
  CodexUsageLimitPromptError,
  markCodexAuthProfileBlockedFromRateLimits,
  refreshCodexUsageLimitPromptError,
} from "./usage-limit-error.js";
import { buildCodexAgentEndMessages, buildCodexUserPromptMessage } from "./user-prompt-message.js";

export async function finalizeCodexAttempt(
  resources: StartedCodexAttemptResources,
  turnRuntime: CodexAttemptTurnState,
  lifecycle: CodexAttemptLifecycleController,
  notifications: CodexAttemptNotificationController,
  requestRuntime: Awaited<ReturnType<typeof prepareCodexAttemptTurnRequest>>,
  activeTurn: CodexAttemptActiveTurn,
): Promise<EmbeddedRunAttemptResult> {
  const { prompt, state: resourceState, trajectoryRecorder } = resources;
  const { context, systemPromptReport } = prompt;
  const { runtime, attemptTools, activeTranscriptTarget, hookContext } = context;
  const { hookRunner } = context;
  const { connection, preparedAuthBinding } = runtime;
  const { effectiveRuntimeProviderId, effectiveRuntimeModelId } = runtime;
  const {
    params,
    terminalState,
    runAbortController,
    activeContextEngine,
    bindingStore,
    bindingIdentity,
    appServer,
    usesSupervisionConnection,
    sessionAgentId,
    contextSessionKey,
    effectiveCwd,
    agentDir,
    attemptStartedAt,
    startupAuthProfileId,
  } = connection;
  const { toolBridge, toolState } = attemptTools;
  const canClearBindingForRecovery = (operation: string) =>
    canClearCodexBindingForRecovery(
      resourceState.thread,
      Boolean(params.expectedSessionRuntimeOwnership),
      operation,
    );
  const { state, completion } = turnRuntime;
  const { emitLifecycleTerminal, buildLifecycleTerminalMeta } = lifecycle;
  const { codexModelCallDiagnostics, buildLlmOutputEvent } = requestRuntime;
  const {
    activeTurnId,
    activeProjector,
    runtimeModelSelection,
    streamState,
    freezeRunTerminalOutcome,
    notifyUserMessagePersisted,
  } = activeTurn;
  await completion;
  const {
    settlement,
    degradedSettlement,
    drainGraceElapsed,
    closeProjection,
    closeSettlement,
    isActive: isSettlementActive,
    readRetainedNativeCommands,
  } = await beginCodexAttemptSettlement(resources, turnRuntime, notifications, activeTurn);
  let projectionDrained: boolean;
  try {
    try {
      projectionDrained = await Promise.race([
        settlement.then(() => true),
        drainGraceElapsed.promise.then(() => false),
        degradedSettlement.then(() => false),
      ]);
      if (runAbortController.signal.aborted) {
        await state.abortCleanup;
      }
    } finally {
      if (!state.projectionClosed) {
        activeProjector.prepareTerminalToolResultCheckpoint(toolBridge.telemetry, {
          readRetainedNativeCommands,
        });
        await resources.runCleanupStep("codex-transcript-checkpoint", closeProjection);
      }
    }
    const steeringMessages = turnRuntime.steeringQueueRef.current?.getAcceptedMessages();
    const result = activeProjector.buildResult(toolBridge.telemetry, {
      yieldDetected: toolState.yieldDetected,
      readRetainedNativeCommands,
      steeringMessages: checkPluginRuntimeRefreshPending(params.pluginRuntimeRefreshPending, false)
        ? steeringMessages
        : undefined,
    });
    result.cyberAccessProgram = requestRuntime.cyberAccessProgram;
    result.cyberAccessProgramFallback = requestRuntime.cyberAccessProgramFallback;
    if (steeringMessages?.length) {
      Object.assign(result, {
        sourceReplyDeliveryState: toolBridge.telemetry.finalSourceReplyDelivered
          ? ("delivered" as const)
          : ("missing" as const),
      });
    }
    const terminalAssistantSource = result.messagesSnapshot.find(
      (message) => readMirrorIdentity(message) === `${activeTurnId}:assistant`,
    );
    const terminalSourceKey =
      terminalAssistantSource?.role === "assistant"
        ? buildCodexMirrorIdempotencyKey(
            `codex-app-server:${resourceState.thread.threadId}`,
            buildCodexMirrorDedupeIdentity(terminalAssistantSource),
          )
        : undefined;
    const projectedTerminal = attemptTerminal.project(result.terminal);
    const isFinalAborted = () =>
      terminalState.explicitCancellationObserved ||
      (!resourceState.executionDisconnectError &&
        (projectedTerminal.aborted ||
          (runAbortController.signal.aborted && !state.clientClosedAbort)));
    const currentPromptError = (fallback: unknown) =>
      resourceState.executionDisconnectError ??
      state.clientClosedPromptError ??
      (state.timeout
        ? `codex app-server ${state.timeout.kind === "execution" ? "execution budget" : "terminal settlement"} timed out`
        : fallback);
    let enrichedPromptError = currentPromptError(projectedTerminal.promptError);
    const enrichedPromptErrorMessage =
      typeof enrichedPromptError === "string"
        ? enrichedPromptError
        : enrichedPromptError instanceof Error
          ? enrichedPromptError.message
          : enrichedPromptError
            ? formatErrorMessage(enrichedPromptError)
            : undefined;
    if (isInvalidCodexImagePayloadError(enrichedPromptErrorMessage)) {
      await clearCodexBindingAfterInvalidImagePayload(
        bindingStore,
        bindingIdentity,
        {
          phase: "turn_completed",
          threadId: resourceState.thread.threadId,
          clientId: resourceState.thread.clientId,
          turnId: activeTurnId,
          error: enrichedPromptErrorMessage,
        },
        connection.authority,
        params.expectedSessionRuntimeOwnership,
      );
    }
    if (
      !params.providerReviewAcknowledgment &&
      resourceState.thread.connectionScope !== "supervision" &&
      shouldUseFreshCodexThreadAfterContextOverflow({
        error: enrichedPromptError,
        contextEngineActive: Boolean(activeContextEngine),
        thread: resourceState.thread,
      }) &&
      canClearBindingForRecovery("clearing a native context after overflow")
    ) {
      embeddedAgentLog.warn(
        "codex app-server context overflow; clearing thread binding for next-turn recovery",
        {
          threadId: resourceState.thread.threadId,
          turnId: activeTurnId,
          error: enrichedPromptErrorMessage,
        },
      );
      await clearCodexBindingForClient(
        bindingStore,
        bindingIdentity,
        resourceState.thread,
        connection.authority,
      );
    }
    const refreshedUsageLimitPromptError = await refreshCodexUsageLimitPromptError({
      config: params.config,
      client: resourceState.client,
      promptError: enrichedPromptError,
      timeoutMs: appServer.requestTimeoutMs,
      signal: runAbortController.signal,
    });
    if (refreshedUsageLimitPromptError) {
      await markCodexAuthProfileBlockedFromRateLimits({
        params,
        authProfileId: startupAuthProfileId,
        rateLimits: refreshedUsageLimitPromptError.rateLimitsForProfile,
      });
      enrichedPromptError = refreshedUsageLimitPromptError.promptError;
    } else if (
      enrichedPromptError instanceof CodexUsageLimitPromptError &&
      state.rateLimitsRevisionBeforeLastTurnStart !== undefined &&
      readCodexRateLimitsRevision(resourceState.client) >
        state.rateLimitsRevisionBeforeLastTurnStart
    ) {
      await markCodexAuthProfileBlockedFromRateLimits({
        params,
        authProfileId: startupAuthProfileId,
        rateLimits: readRecentCodexRateLimits(resourceState.client),
      });
    }
    const projectTerminalOutcome = () => {
      const effectiveTimedOut = state.timeout !== undefined;
      const clientClosedPromptErrorForFinal = state.clientClosedPromptError;
      const finalPromptError = currentPromptError(enrichedPromptError);
      const finalPromptErrorSource =
        effectiveTimedOut || clientClosedPromptErrorForFinal
          ? "prompt"
          : projectedTerminal.promptErrorSource;
      const codexAppServerFailureKind = clientClosedPromptErrorForFinal
        ? "client_closed_before_turn_completed"
        : state.timeout?.kind === "settlement"
          ? "turn_settlement_timeout"
          : undefined;
      const replayBlockedReason = codexAppServerFailureKind
        ? resolveCodexAppServerReplayBlockedReason(result)
        : undefined;
      const promptTimeoutOutcome = buildCodexAppServerPromptTimeoutOutcome(state.timeout);
      const failureDiagnostics =
        codexAppServerFailureKind === "client_closed_before_turn_completed" &&
        state.clientClosedDiagnostic
          ? { transportError: state.clientClosedDiagnostic }
          : state.timeout?.kind === "settlement"
            ? { timeoutMs: state.timeout.timeoutMs }
            : undefined;
      const codexAppServerFailure = codexAppServerFailureKind
        ? ({
            kind: codexAppServerFailureKind,
            transport: appServer.start.transport,
            threadId: resourceState.thread.threadId,
            turnId: activeTurnId,
            replaySafe:
              codexAppServerFailureKind === "client_closed_before_turn_completed" &&
              replayBlockedReason === undefined,
            ...(replayBlockedReason ? { replayBlockedReason } : {}),
            ...(failureDiagnostics ? { diagnostics: failureDiagnostics } : {}),
          } satisfies NonNullable<EmbeddedRunAttemptResult["codexAppServerFailure"]>)
        : undefined;
      const finalAborted = isFinalAborted();
      if (finalAborted && result.attemptUsage) {
        result.attemptUsage = { ...result.attemptUsage, contextUsage: { state: "unavailable" } };
      }
      const completedTurnStatus = activeProjector.getCompletedTurnStatus();
      const locallyCompletedTurn =
        state.completed &&
        state.localCompletionRequested &&
        !state.timeout &&
        clientClosedPromptErrorForFinal === undefined;
      const turnSucceeded =
        !finalAborted &&
        !effectiveTimedOut &&
        (finalPromptError === null || finalPromptError === undefined) &&
        (completedTurnStatus === "completed" || locallyCompletedTurn);
      const completedSourceReply =
        result.sourceReplyDeliveryState !== undefined
          ? result.sourceReplyDeliveryState === "delivered"
          : toolBridge.telemetry.finalSourceReplyDelivered ||
            toolBridge.telemetry.messagingToolSentTargets.some(
              (target) => target.sourceReplyFinal === true,
            );
      if (completedSourceReply) {
        result.agentHarnessResultClassification = undefined;
      }
      const attemptSucceeded =
        turnSucceeded && result.agentHarnessResultClassification === undefined;
      result.terminal = attemptTerminal.normalize({
        settlementWarning: state.settlementWarning,
        timedOut: effectiveTimedOut,
        aborted: finalAborted,
        promptError: finalPromptError,
        promptErrorSource: finalPromptErrorSource,
      });
      for (const message of [
        result.lastAssistant,
        result.currentAttemptAssistant,
        terminalAssistantSource,
      ]) {
        applyCodexAssistantTerminalOutcome(message, finalAborted, finalPromptError);
      }
      return {
        effectiveTimedOut,
        finalPromptError,
        codexAppServerFailure,
        promptTimeoutOutcome,
        finalAborted,
        turnSucceeded,
        attemptSucceeded,
        completedTurnStatus,
      };
    };
    const beforeMirror = projectTerminalOutcome();
    if (beforeMirror.turnSucceeded) {
      state.pluginRefreshAtCompletion = checkPluginRuntimeRefreshPending(
        params.pluginRuntimeRefreshPending,
        false,
      );
    }
    const deferAnswer = state.pluginRefreshAtCompletion || state.unconsumedUserInput.size > 0;
    const provisionalAnswer =
      deferAnswer &&
      terminalAssistantSource &&
      beforeMirror.completedTurnStatus === "completed" &&
      !state.localCompletionRequested;
    type MirrorOutcome = Awaited<ReturnType<typeof codexTranscriptMirrorRuntime.mirrorBestEffort>>;
    const unavailableMirror: MirrorOutcome = {
      assistantTranscriptOwned: false,
      mirroredMessages: [],
    };
    let mirrorOutcome = unavailableMirror;
    const mirrorFinal = (part?: "work" | "terminal") => {
      const warning = state.settlementWarning;
      const mirrorTerminal = projectTerminalOutcome();
      state.pendingSettlementStage = "transcript/mirror";
      return codexTranscriptMirrorRuntime.mirrorBestEffort({
        assertWriteCurrent: createNativeSessionBindingScope(() => {
          if (!isSettlementActive() || state.settlementWarning !== warning) {
            throw new Error("Codex transcript settlement is no longer active");
          }
          const current = projectTerminalOutcome();
          if (
            (part === "terminal" &&
              (!current.turnSucceeded ||
                runAbortController.signal.aborted ||
                resourceState.nativeSettlementExpired)) ||
            current.finalAborted !== mirrorTerminal.finalAborted ||
            current.effectiveTimedOut !== mirrorTerminal.effectiveTimedOut ||
            current.finalPromptError !== mirrorTerminal.finalPromptError
          ) {
            throw new Error("Codex transcript terminal outcome changed before write");
          }
        }).assertLegacyCurrent,
        params,
        contextHandoff: prompt.contextHandoff,
        settlementWarning: warning,
        agentId: sessionAgentId,
        notifyUserMessagePersisted,
        part,
        result,
        sessionKey: contextSessionKey,
        cwd: effectiveCwd,
        threadId: resourceState.thread.threadId,
        turnId: activeTurnId,
        omittedMirrorIdentities: activeProjector.transcriptCheckpoint.omittedMirrorIdentities,
      });
    };
    const graceCutoff = drainGraceElapsed.promise.then(() => unavailableMirror);
    const mirrorWithinGrace = (part?: "work" | "terminal") =>
      Promise.race([mirrorFinal(part), graceCutoff]);
    if (projectionDrained && isSettlementActive() && !state.settlementWarning) {
      mirrorOutcome = await Promise.race([
        mirrorFinal(deferAnswer ? "work" : undefined),
        graceCutoff,
        degradedSettlement.then(() => unavailableMirror),
      ]);
    }
    if (state.settlementWarning && !runAbortController.signal.aborted) {
      mirrorOutcome = await mirrorWithinGrace(deferAnswer ? "work" : undefined);
      if (mirrorOutcome === unavailableMirror) {
        trajectoryRecorder?.recordEvent("turn.settlement_persistence_unavailable", {
          pendingStage: "transcript/mirror",
          threadId: resourceState.thread.threadId,
          turnId: activeTurnId,
        });
      }
    }
    if (toolState.yieldMessage && projectTerminalOutcome().turnSucceeded) {
      state.pendingSettlementStage = "transcript/yield-context";
      await Promise.race([
        appendSessionYieldContext({
          ...activeTranscriptTarget.sessionTarget,
          agentId: activeTranscriptTarget.agentId,
          sessionId: activeTranscriptTarget.sessionId,
          sessionKey: activeTranscriptTarget.sessionKey,
          config: params.config,
          message: toolState.yieldMessage,
          assertCurrent: () => {
            connection.assertLegacyCurrent();
            if (!isSettlementActive() || !projectTerminalOutcome().turnSucceeded) {
              throw new Error("Codex yield settlement is no longer active");
            }
          },
        }),
        drainGraceElapsed.promise,
        degradedSettlement,
      ]);
    }
    await settleReplyMedia(activeTurn, result, turnRuntime, runAbortController.signal);
    if (provisionalAnswer) {
      const succeeded =
        !runAbortController.signal.aborted && projectTerminalOutcome().turnSucceeded;
      state.pluginRefreshAtCompletion =
        succeeded && checkPluginRuntimeRefreshPending(params.pluginRuntimeRefreshPending, false);
      const canSettleAnswer = () =>
        isSettlementActive() &&
        !runAbortController.signal.aborted &&
        projectTerminalOutcome().turnSucceeded;
      if (
        !state.pluginRefreshAtCompletion &&
        state.unconsumedUserInput.size === 0 &&
        (projectionDrained || state.settlementWarning) &&
        canSettleAnswer()
      ) {
        const initialWarning = state.settlementWarning;
        let terminal = await mirrorWithinGrace("terminal");
        if (
          !initialWarning &&
          state.settlementWarning &&
          !terminal.assistantTranscriptOwned &&
          canSettleAnswer()
        ) {
          terminal = await mirrorWithinGrace("terminal");
        }
        mirrorOutcome = {
          ...terminal,
          mirroredMessages: [...mirrorOutcome.mirroredMessages, ...terminal.mirroredMessages],
        };
      }
    }

    closeSettlement();
    const {
      effectiveTimedOut,
      finalPromptError,
      codexAppServerFailure,
      promptTimeoutOutcome,
      finalAborted,
      turnSucceeded,
      attemptSucceeded,
      completedTurnStatus,
    } = projectTerminalOutcome();
    terminalState.settledTurnStatus = turnSucceeded
      ? "completed"
      : completedTurnStatus === "failed" &&
          !finalAborted &&
          !effectiveTimedOut &&
          !state.clientClosedPromptError &&
          !resourceState.executionDisconnectError
        ? "failed"
        : undefined;
    terminalState.sharedAbortAllowedAfterTerminalOutcome = shouldKeepCodexSharedAbortOpen({
      trigger: params.trigger,
      result,
      attemptSucceeded,
      explicitCancellationObserved: terminalState.explicitCancellationObserved,
    });
    freezeRunTerminalOutcome();
    const modelCallFailureKind =
      classifyCodexModelCallFailureKind({
        error: finalPromptError,
        timedOut: effectiveTimedOut,
        runAborted: finalAborted,
        abortReason: terminalState.explicitCancellationReason ?? runAbortController.signal.reason,
        clientClosedAbort: state.clientClosedAbort,
        formatError: formatErrorMessage,
      }) ?? (finalAborted ? "aborted" : undefined);
    if (modelCallFailureKind) {
      codexModelCallDiagnostics.emitError(
        finalPromptError ?? "codex app-server attempt interrupted",
        {
          failureKind: modelCallFailureKind,
        },
      );
    } else if (finalPromptError) {
      codexModelCallDiagnostics.emitError(finalPromptError);
    } else {
      codexModelCallDiagnostics.emitCompleted(result);
    }
    const { assistantTranscriptOwned, assistantTranscriptIdempotencyKey, terminalAnchor } =
      mirrorOutcome;
    const settledTurnFinalizationEligible =
      state.unconsumedUserInput.size === 0 &&
      result.assistantTexts.every((text) => !text.trim()) &&
      result.messagesSnapshot.some((message) => message.role === "toolResult") &&
      (!finalPromptError || activeProjector.settledTurnFailureFinalizationAllowed);
    runAgentHarnessLlmOutputHook({
      event: {
        ...buildLlmOutputEvent(),
        assistantTexts: result.assistantTexts,
        ...(result.lastAssistant ? { lastAssistant: result.lastAssistant } : {}),
        ...(result.attemptUsage ? { usage: result.attemptUsage } : {}),
      },
      ctx: hookContext,
      hookRunner,
    });
    const providerRefusal = result.currentAttemptAssistant?.diagnostics?.some(
      (diagnostic) => diagnostic.type === "provider_refusal",
    );
    await runCodexAgentEndHook(params, {
      completedTurnSource:
        providerRefusal ||
        state.pluginRefreshAtCompletion ||
        state.unconsumedUserInput.size > 0 ||
        (provisionalAnswer && !assistantTranscriptOwned)
          ? undefined
          : terminalAnchor,
      event: {
        messages: buildCodexAgentEndMessages(params, result.messagesSnapshot, activeTurnId),
        success: !finalAborted && !finalPromptError,
        ...(finalPromptError ? { error: formatErrorMessage(finalPromptError) } : {}),
        durationMs: Date.now() - attemptStartedAt,
        modelIterations: result.modelIterations,
      },
      ctx: {
        ...hookContext,
        modelProviderId: resourceState.thread.modelProvider ?? effectiveRuntimeProviderId,
        modelId: resourceState.thread.model ?? effectiveRuntimeModelId,
        authProfileId: resourceState.thread.authProfileId ?? startupAuthProfileId,
        toolNames: flattenCodexDynamicToolFunctions(attemptTools.toolBridge.availableSpecs)
          .map((tool) => tool.name)
          .filter(
            (name) =>
              !attemptTools.toolBridge.availableTools.some(
                (tool) => tool.name === name && !isCodexDynamicToolCallable(tool),
              ),
          ),
        compacted: (result.compactionCount ?? 0) > 0,
        senderId: params.senderId ?? undefined,
        foregroundPromptContext: buildEmbeddedForegroundPromptContext(
          { ...params, agentId: sessionAgentId },
          agentDir,
        ),
      },
      hookRunner,
    });
    state.shouldDelayNativeHookRelayUnregister =
      completedTurnStatus === "completed" &&
      !effectiveTimedOut &&
      !runAbortController.signal.aborted &&
      !finalAborted &&
      !finalPromptError;
    if (
      turnSucceeded &&
      !runAbortController.signal.aborted &&
      !state.pluginRuntimeRefreshStop &&
      !resourceState.nativeSettlementExpired
    ) {
      try {
        const continuityCalibration = context.promptState.noEngineContinuityProjectionApplied
          ? buildCodexContinuityCalibration({
              promptChars: prompt.turnState.codexTurnPromptText.length,
              inputTokens:
                result.attemptUsage?.contextUsage?.state === "available"
                  ? (result.attemptUsage.contextUsage.promptTokens ?? 0)
                  : 0,
            })
          : undefined;
        await bindingStore.mutate(
          bindingIdentity,
          {
            kind: "patch",
            threadId: resourceState.thread.threadId,
            clientId: resourceState.thread.clientId,
            patch: {
              historyCoveredThrough: new Date().toISOString(),
              ...(continuityCalibration ? { continuityCalibration } : {}),
            },
          },
          connection.assertCurrent,
          connection.authority,
        );
      } catch (error) {
        if (resourceState.thread.connectionScope === "supervision") {
          throw error;
        }
        if (canClearBindingForRecovery("clearing native coverage after a completed turn")) {
          const cleared = await clearCodexBindingForClient(
            bindingStore,
            bindingIdentity,
            resourceState.thread,
            connection.authority,
          );
          if (!cleared) {
            throw error;
          }
          embeddedAgentLog.warn(
            "codex app-server binding coverage update failed after completed turn; cleared stale binding",
            { threadId: resourceState.thread.threadId, turnId: activeTurnId, error },
          );
        }
      }
    }
    recordCodexTrajectoryCompletion(trajectoryRecorder, {
      result,
      threadId: resourceState.thread.threadId,
      turnId: activeTurnId,
      timedOut: effectiveTimedOut,
      yieldDetected: toolState.yieldDetected,
    });
    trajectoryRecorder?.recordEvent("session.ended", {
      status: finalPromptError
        ? "error"
        : finalAborted || effectiveTimedOut
          ? "interrupted"
          : "success",
      threadId: resourceState.thread.threadId,
      turnId: activeTurnId,
      timedOut: effectiveTimedOut,
      yieldDetected: toolState.yieldDetected,
      promptError: normalizeCodexTrajectoryError(finalPromptError),
    });
    resourceState.trajectoryEndRecorded = true;
    const terminalAssistantText = collectTerminalAssistantText(result);
    const terminalAssistantItemId = assistantTranscriptIdempotencyKey ?? terminalSourceKey;
    if (
      !state.pluginRefreshAtCompletion &&
      state.unconsumedUserInput.size === 0 &&
      (!provisionalAnswer ||
        (turnSucceeded &&
          !resourceState.nativeSettlementExpired &&
          (params.sessionTarget ? assistantTranscriptOwned : !state.settlementWarning))) &&
      terminalAssistantText &&
      (assistantTranscriptIdempotencyKey ||
        ((!streamState.eventEmitted || streamState.needsTerminalSnapshot) &&
          !finalAborted &&
          !finalPromptError))
    ) {
      void emitCodexAppServerEvent(params, {
        stream: "assistant",
        data: {
          text: terminalAssistantText,
          ...(terminalAssistantItemId
            ? {
                itemId: terminalAssistantItemId,
                replace: true,
                replaceable: true,
              }
            : {}),
        },
      });
    }
    const finalizedResult: EmbeddedRunAttemptResult = Object.assign(result, {
      ...(runtimeModelSelection ? { runtimeModelSelection } : {}),
      ...(turnSucceeded && state.pluginRefreshAtCompletion
        ? {
            pluginRuntimeRefreshMessages:
              params.suppressNextUserMessagePersistence && !params.pluginRuntimeRefreshMessages
                ? [
                    params.userTurnTranscriptRecorder?.getPersistedMessage?.() ??
                      buildCodexUserPromptMessage(params),
                    ...result.messagesSnapshot,
                  ]
                : result.messagesSnapshot,
          }
        : {}),
      ...(toolState.yieldAcknowledgment
        ? { yieldAcknowledgment: toolState.yieldAcknowledgment }
        : {}),
      ...(codexAppServerFailure ? { codexAppServerFailure } : {}),
      ...(promptTimeoutOutcome ? { promptTimeoutOutcome } : {}),
      ...(assistantTranscriptOwned ? { assistantTranscriptOwned: true } : {}),
      ...(assistantTranscriptIdempotencyKey ? { assistantTranscriptIdempotencyKey } : {}),
      ...(terminalAnchor ? { contextEngineTerminalAnchor: terminalAnchor } : {}),
      ...(settledTurnFinalizationEligible
        ? { settledTurnFinalizationContext: Object.freeze({ source: "unavailable" as const }) }
        : {}),
      ...(resourceState.runtimeArtifact ? { runtimeArtifact: resourceState.runtimeArtifact } : {}),
      ...(resourceState.runtimeContinuationStarted ? { runtimeContinuationStarted: true } : {}),
      ...(!finalAborted && !effectiveTimedOut && !finalPromptError && preparedAuthBinding
        ? { authBindingFingerprint: preparedAuthBinding.fingerprint }
        : {}),
      systemPromptReport,
    });
    if (turnSucceeded && state.unconsumedUserInput.size > 0) {
      reportAgentHarnessUnconsumedUserInput([...state.unconsumedUserInput.values()]);
    }
    if (settledTurnFinalizationEligible) {
      await params.onSettledTurn?.(finalizedResult, async () => {
        const continuedPrompt = params.suppressNextUserMessagePersistence
          ? params.userTurnTranscriptRecorder?.getPersistedMessage?.()
          : undefined;
        const continuedPromptIdentity = continuedPrompt && readMirrorIdentity(continuedPrompt);
        const evidencePrefix = continuedPrompt && continuedPromptIdentity ? [continuedPrompt] : [];
        const finalizationContext =
          (!usesSupervisionConnection && !resourceState.nativeSettlementExpired
            ? await captureCodexSettledTurnFinalizationContext({
                ...activeTranscriptTarget,
                model: resourceState.thread.model,
                modelProvider: resourceState.thread.modelProvider,
                authProfileId: startupAuthProfileId,
                mirroredMessages: [...evidencePrefix, ...mirrorOutcome.mirroredMessages],
                settledMessages: [...evidencePrefix, ...result.messagesSnapshot],
                ...(continuedPromptIdentity ? { promptIdentity: continuedPromptIdentity } : {}),
                turnId: activeTurnId,
                promptSuppressed:
                  params.suppressNextUserMessagePersistence === true &&
                  !params.userTurnTranscriptRecorder,
                signal: params.abortSignal,
                assertActive: connection.assertCurrent,
                withCurrent: connection.withCurrent,
              })
            : undefined) ?? Object.freeze({ source: "unavailable" as const });
        if (finalizationContext.source === "unavailable") {
          embeddedAgentLog.warn("codex settled-turn finalization context is unavailable", {
            runId: params.runId,
            threadId: resourceState.thread.threadId,
            turnId: activeTurnId,
            reason: usesSupervisionConnection
              ? "native_auth_finalization_unsupported"
              : "context_unavailable",
          });
        }
        return finalizationContext;
      });
    }
    emitLifecycleTerminal({
      phase: finalPromptError ? "error" : "end",
      ...(finalPromptError ? { error: finalPromptError } : {}),
      ...(assistantTranscriptIdempotencyKey ? { assistantTranscriptIdempotencyKey } : {}),
      ...buildLifecycleTerminalMeta({
        aborted: finalAborted,
        timedOut: effectiveTimedOut,
        yielded: finalPromptError ? undefined : toolState.yieldDetected,
      }),
    });
    if (turnSucceeded && toolState.yieldDetected && !runAbortController.signal.aborted) {
      resourceState.nativeHookRelay?.authorizeRetentionAfterSuccessfulYield();
    }
    if (projectionDrained && terminalState.settledTurnStatus === "failed") {
      retireCodexTransportAfterFailure(resourceState, finalPromptError);
    }
    return finalizedResult;
  } finally {
    closeSettlement();
  }
}
