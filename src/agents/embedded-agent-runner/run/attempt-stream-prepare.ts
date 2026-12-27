import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  MessageInjectionClosedError,
  MessageInjectionPolicyMismatchError,
  MessageInjectionTargetUnavailableError,
} from "../../../auto-reply/reply/message-injection-authority.js";
import { captureAgentRunLifecycleGeneration } from "../../../infra/agent-events.js";
import {
  getAgentRunContext,
  validateAgentRunDelegatedAuthority,
} from "../../../infra/agent-run-registry.js";
import { freezeDiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import type { MessagePresentation } from "../../../interactive/payload.js";
import type { AssistantHistoryMessage } from "../../../llm/types.js";
import { closeDiagnosticEmbeddedRunOwner } from "../../../logging/diagnostic-run-activity.js";
import { getGlobalHookRunner } from "../../../plugins/hook-runner-global.js";
import { getModelProviderRuntimePluginHandle } from "../../../plugins/provider-hook-runtime.js";
import { projectNestedToolActivityForHooks } from "../../../sessions/nested-tool-activity.js";
import { markReplyOperationUserReplyAccepted } from "../../../sessions/reply-operation-accepted-reply.js";
import { markReplyOperationOfferingReminders } from "../../../sessions/reply-operation-reminder-offer.js";
import type { ReplyToolAuthorityPreparation } from "../../../sessions/session-controller.contracts.js";
import { emitSessionLifecycleEvent } from "../../../sessions/session-lifecycle-events.js";
import { readUnsentRecording } from "../../../sessions/user-turn-transcript-admission.js";
import { readRunOperatorAuthority } from "../../admitted-run-context.js";
import { prepareAgentRunTerminalReply } from "../../agent-run-terminal-reply.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../defaults.js";
import { countActiveToolExecutions } from "../../embedded-agent-subscribe.handlers.tools.start.js";
import { subscribeEmbeddedAgentSession } from "../../embedded-agent-subscribe.js";
import { cancelPendingAgentQuestionForSession } from "../../harness/gateway-question.js";
import type { QuestionInputAuthority as InputAuthority } from "../../harness/host-private-capabilities.js";
import { runAgentHarnessBeforeAgentFinalizeHook } from "../../harness/lifecycle-hook-helpers.js";
import { bindAgentHarnessHookMessages } from "../../harness/lifecycle-hook-messages.js";
import { recordingMatchesAttempt } from "../../model-input.js";
import { fitsReadAudioTurn } from "../../read-audio.js";
import { resolveReplyExpectation } from "../../reply-completion.js";
import {
  AGENT_RUN_RESTART_ABORT_STOP_REASON,
  createAgentRunRestartAbortError,
  createAgentRunSupersededAbortError,
  isAgentRunRestartAbortReason,
} from "../../run-termination.js";
import { getSteeringMessageIdentity } from "../../sessions/steering-message-identity.js";
import { log } from "../logger.js";
import { detachPromptCacheObservation } from "../prompt-cache-observability.js";
import { readSessionForkContext } from "../provider-prompt-state.js";
import {
  getEmbeddedRunAttachment,
  isCurrentEmbeddedRunAttachment,
  ACTIVE_EMBEDDED_RUNS_BY_RUN_ID,
} from "../run-state.js";
import {
  detachActiveEmbeddedRun,
  type EmbeddedAgentQueueMessageOptions,
  attachActiveEmbeddedRun,
} from "../runs.js";
import { buildEmbeddedAgentHookContext } from "./agent-hook-context.js";
import { prepareAttemptCompletionCheck } from "./attempt-completion-check.js";
import { readAttemptNestedToolActivity } from "./attempt-nested-tool-activity.js";
import {
  claimEmbeddedPendingUserInputAnswer,
  createPendingSteerToolControl,
  steerActiveSessionWithOptionalDeliveryWait,
} from "./attempt-queue-message.js";
import { deliverRunJobResults } from "./attempt-run-jobs.js";
import {
  withEmbeddedAttemptSteeringAdmission,
  type EmbeddedAttemptSteeringAdmission,
} from "./attempt-steering-admission.js";
import type {
  PrepareEmbeddedAttemptStreamInput,
  AttemptStreamQueueHandle,
} from "./attempt-stream-prepare.types.js";
import { createSubscribedToolSearchExecutor } from "./attempt-tool-search-executor.js";
import {
  createEmbeddedAttemptDeferredLifecycleOwner,
  type EmbeddedAttemptDeferredLifecycleOwner,
} from "./deferred-lifecycle-owner.js";
import { prepareBackgroundCapacityMove } from "./execution-capacity.js";
import {
  resolveFinalAssistantRawText,
  resolveFinalAssistantVisibleText,
  resolveReportedModelRef,
} from "./helpers.js";
import { resolveProviderRefusal } from "./provider-refusal.js";

export function prepareEmbeddedAttemptStream(input: PrepareEmbeddedAttemptStreamInput) {
  return withEmbeddedAttemptSteeringAdmission(
    input.agentSession.activeSession,
    input.runAbortController.signal,
    (admission) => prepareStream(input, admission),
  );
}

function prepareStream(
  input: PrepareEmbeddedAttemptStreamInput,
  admission: EmbeddedAttemptSteeringAdmission,
) {
  const { attempt, agentSession, recoverStalledModelCall, applyPermissionMode } = input;
  const { activeSession, hookRunner } = agentSession;
  if (input.offersReminders && attempt.replyOperation) {
    markReplyOperationOfferingReminders(attempt.replyOperation);
  }
  let stalledModelRecoveryAccepted = false;
  let beforeAgentFinalizeRevisionReason: string | undefined;
  let pluginForcedFinalize = false;
  let beforeAgentFinalizeRevisionEntryId: string | undefined;
  let finalPresentationCandidate:
    | { assistant: AssistantHistoryMessage; presentation: MessagePresentation }
    | undefined;
  let activeQueueAdmissions = 0;
  const pendingSteers = new Set<string>();
  const moved = new AbortController();
  const isRunStoppedState = (state: ReturnType<typeof input.getRunState>) =>
    !admission.accepting || state.aborted || input.runAbortController.signal.aborted;
  const isRunStopped = () => isRunStoppedState(input.getRunState());
  const isSteeringAdmissionOpen = () => {
    const state = input.getRunState();
    return !isRunStoppedState(state) && !state.yieldDetected;
  };
  const canRevise = attempt.operation !== "settled-tool-finalization";
  const shouldRunBeforeAgentFinalize = canRevise && hookRunner?.hasHooks("before_agent_finalize");
  const completionCheck = prepareAttemptCompletionCheck(attempt, canRevise);
  const batch = attempt.completionCheck?.conversationScribe?.batch;
  type BeforeTerminalDelivery = Parameters<
    typeof subscribeEmbeddedAgentSession
  >[0]["onBeforeTerminalDelivery"];
  const finalizeBeforeTerminalDelivery: BeforeTerminalDelivery =
    shouldRunBeforeAgentFinalize || completionCheck
      ? async (
          event,
        ): Promise<void | { continueCurrentTurn: true } | { suppressTerminalDelivery: true }> => {
          finalPresentationCandidate = undefined;
          if (
            beforeAgentFinalizeRevisionReason ||
            event.willRetry ||
            event.isError ||
            event.incompleteTerminalAssistant ||
            (!batch && !event.hasAssistantVisibleText)
          ) {
            return;
          }
          const lastAssistant =
            event.lastAssistant?.role === "assistant" ? event.lastAssistant : undefined;
          const lastAssistantMessage =
            normalizeOptionalString(resolveFinalAssistantVisibleText(lastAssistant)) ??
            normalizeOptionalString(resolveFinalAssistantRawText(lastAssistant)) ??
            normalizeOptionalString(event.assistantTexts.join("\n\n")) ??
            "";
          if (!batch && !lastAssistantMessage) {
            return;
          }
          const state = input.getRunState();
          const hasCompletedClientToolCall = agentSession.clientToolCallSlots.some(
            (slot) => slot.completed,
          );
          if (
            state.aborted ||
            input.runAbortController.signal.aborted ||
            state.promptError ||
            state.timedOut ||
            hasCompletedClientToolCall ||
            state.yieldDetected ||
            (!batch &&
              resolveReplyExpectation(attempt) !== "result-required" &&
              prepareAgentRunTerminalReply({ rawText: lastAssistantMessage }).terminalReply
                .disposition === "silent")
          ) {
            return;
          }
          const maxRevisionAttempts = attempt.maxBeforeAgentFinalizeRevisions ?? 0;
          const hookRevisionLimitReached =
            maxRevisionAttempts > 0 &&
            (attempt.beforeAgentFinalizeRevisionAttempts ?? 0) >= maxRevisionAttempts;
          if (shouldRunBeforeAgentFinalize && hookRevisionLimitReached) {
            log.warn(
              `before_agent_finalize revision limit reached; skipping further finalize hooks ` +
                `runId=${attempt.runId} sessionId=${attempt.sessionId} ` +
                `attempts=${attempt.beforeAgentFinalizeRevisionAttempts ?? 0}/${maxRevisionAttempts}`,
            );
          }
          admission.accepting = false;
          if (
            activeQueueAdmissions > 0 ||
            activeSession.pendingMessageCount > 0 ||
            activeSession.agent.hasQueuedMessages()
          ) {
            admission.accepting = true;
            return;
          }
          let keepAdmissionClosed = false;
          try {
            let outcome: Awaited<ReturnType<typeof runAgentHarnessBeforeAgentFinalizeHook>> = {
              action: "continue",
            };
            if (shouldRunBeforeAgentFinalize && !hookRevisionLimitReached) {
              const reportedModelRef = resolveReportedModelRef({
                provider: attempt.provider,
                model: attempt.modelId,
                assistant: lastAssistant,
              });
              outcome = await runAgentHarnessBeforeAgentFinalizeHook({
                event: bindAgentHarnessHookMessages(
                  {
                    runId: attempt.runId,
                    supportsFinalPresentation: true,
                    sessionId: attempt.sessionId,
                    ...(attempt.sessionKey ? { sessionKey: attempt.sessionKey } : {}),
                    provider: reportedModelRef.provider,
                    model: reportedModelRef.model,
                    ...((attempt.cwd ?? attempt.workspaceDir)
                      ? { cwd: attempt.cwd ?? attempt.workspaceDir }
                      : {}),
                    ...(attempt.sessionFile ? { transcriptPath: attempt.sessionFile } : {}),
                    stopHookActive: false,
                    lastAssistantMessage,
                    messages: activeSession.messages,
                  },
                  async () => {
                    const activities = await readAttemptNestedToolActivity(
                      activeSession.sessionManager,
                      input.nestedToolActivityState,
                    );
                    if (
                      input.runAbortController.signal.aborted ||
                      input.getRunState().aborted ||
                      admission.closed ||
                      !isCurrentRegistration()
                    ) {
                      throw new Error("Nested tool finalization is no longer current");
                    }
                    return projectNestedToolActivityForHooks(activeSession.messages, activities);
                  },
                ),
                ctx: {
                  ...buildEmbeddedAgentHookContext(
                    attempt,
                    input.hookAgentId,
                    freezeDiagnosticTraceContext(input.diagnosticTrace),
                  ),
                  modelProviderId: reportedModelRef.provider,
                  modelId: reportedModelRef.model,
                },
                hookRunner,
              });
            }
            const acceptFinalPresentation = () => {
              const current = input.getRunState();
              if (
                outcome.action !== "revise" &&
                outcome.finalPresentation &&
                lastAssistant &&
                !event.hasPendingContinuation &&
                !agentSession.hasDeliveredSourceReply() &&
                !input.runAbortController.signal.aborted &&
                !current.aborted &&
                !current.timedOut &&
                !current.promptError &&
                !current.yieldDetected &&
                !admission.closed &&
                isCurrentRegistration()
              ) {
                finalPresentationCandidate = {
                  assistant: lastAssistant,
                  presentation: outcome.finalPresentation,
                };
              }
            };
            if (outcome.action === "finalize") {
              pluginForcedFinalize = true;
              if (attempt.completionCheck) {
                attempt.completionCheck.unfinishedPlan = false;
              }
              acceptFinalPresentation();
              return;
            }
            if (outcome.action === "revise") {
              if (event.hadDeterministicSideEffect) {
                log.warn(
                  `before_agent_finalize requested revision after potential side effects; not rewinding ` +
                    `runId=${attempt.runId} sessionId=${attempt.sessionId}`,
                );
              } else if (!event.assistantEntryId) {
                log.warn(
                  `before_agent_finalize revision lacks a persisted assistant entry; not rewinding ` +
                    `runId=${attempt.runId} sessionId=${attempt.sessionId}`,
                );
              } else {
                keepAdmissionClosed = true;
                beforeAgentFinalizeRevisionEntryId = event.assistantEntryId;
                beforeAgentFinalizeRevisionReason = outcome.reason;
                return { suppressTerminalDelivery: true };
              }
            }
            const currentState = input.getRunState();
            if (
              !completionCheck ||
              lastAssistant?.stopReason !== "stop" ||
              resolveProviderRefusal(lastAssistant) ||
              event.hasPendingContinuation ||
              agentSession.hasDeliveredSourceReply() ||
              input.runAbortController.signal.aborted ||
              currentState.aborted ||
              currentState.timedOut ||
              currentState.promptError ||
              currentState.yieldDetected ||
              admission.closed ||
              activeSession.pendingMessageCount > 0 ||
              activeSession.agent.hasQueuedMessages() ||
              !hasCurrentRegistration()
            ) {
              acceptFinalPresentation();
              return;
            }
            const action = completionCheck.next(lastAssistantMessage);
            if (!action) {
              acceptFinalPresentation();
              return;
            }
            if ("failure" in action) {
              keepAdmissionClosed = true;
              beforeAgentFinalizeRevisionEntryId = event.assistantEntryId;
              beforeAgentFinalizeRevisionReason = action.failure;
              return { suppressTerminalDelivery: true };
            }
            await activeSession.sendCustomMessage(action.message, { deliverAs: "followUp" });
            return { continueCurrentTurn: true };
          } finally {
            if (!keepAdmissionClosed) {
              admission.accepting = true;
            }
          }
        }
      : undefined;
  const runJobScopeKey = attempt.sessionKey?.trim() || attempt.sessionId;
  let acknowledgeSentJob: (() => void) | undefined;
  const onBeforeTerminalDelivery: BeforeTerminalDelivery =
    finalizeBeforeTerminalDelivery || attempt.oneShotCliRun
      ? async (event) => {
          if (!event.isError && !isRunStopped()) {
            acknowledgeSentJob?.();
          }
          const outcome = await finalizeBeforeTerminalDelivery?.(event);
          const state = input.getRunState();
          if (
            outcome ||
            pluginForcedFinalize ||
            !attempt.oneShotCliRun ||
            event.willRetry ||
            event.isError ||
            (event.lastAssistant?.role === "assistant" &&
              event.lastAssistant.stopReason !== "stop") ||
            isRunStopped() ||
            state.yieldDetected ||
            state.promptError ||
            state.timedOut ||
            activeSession.agent.hasQueuedMessages()
          ) {
            return outcome;
          }
          acknowledgeSentJob = await deliverRunJobResults({
            scopeKey: runJobScopeKey,
            signal: input.runAbortController.signal,
            watchdogAttempt: input.diagnosticOwner.watchdogAttempt,
            contextWindowTokens: () =>
              attempt.contextTokenBudget ?? attempt.model.contextWindow ?? DEFAULT_CONTEXT_TOKENS,
            context: {
              agentId: input.hookAgentId,
              sessionId: attempt.sessionId,
              sessionKey: attempt.sessionKey ?? attempt.sandboxSessionKey,
              runId: attempt.runId,
            },
            send: (message) => activeSession.sendCustomMessage(message, { deliverAs: "followUp" }),
          });
          return acknowledgeSentJob ? { continueCurrentTurn: true } : undefined;
        }
      : undefined;

  const clearActiveRun = () =>
    detachActiveEmbeddedRun(
      attempt.sessionId,
      queueHandle,
      attempt.sessionKey,
      attempt.sessionFile,
      undefined,
      registration,
    );
  let deferredLifecycleOwner: EmbeddedAttemptDeferredLifecycleOwner | undefined;
  const streamSubscription = subscribeEmbeddedAgentSession({
    runId: attempt.runId,
    sessionId: attempt.sessionId,
    sessionKey: attempt.sessionKey,
    lifecycleGeneration: attempt.lifecycleGeneration,
    initialReplayState: attempt.initialReplayState,
    assistantErrorTranscript: attempt.assistantErrorTranscript,
    verboseLevel: attempt.verboseLevel,
    toolResultFormat: attempt.toolResultFormat,
    toolProgressDetail: attempt.toolProgressDetail,
    shouldEmitToolResult: attempt.shouldEmitToolResult,
    shouldEmitToolOutput: attempt.shouldEmitToolOutput,
    sourceReplyDeliveryMode: attempt.sourceReplyDeliveryMode,
    messageToolFinalByDefault: attempt.messageToolFinalByDefault,
    onToolResult: attempt.onToolResult,
    onAgentToolResult: completionCheck?.onAgentToolResult ?? attempt.onAgentToolResult,
    observeToolTerminal: attempt.observeToolTerminal,
    onReasoningStream: attempt.onReasoningStream,
    streamReasoningInNonStreamModes: attempt.streamReasoningInNonStreamModes,
    onReasoningEnd: attempt.onReasoningEnd,
    blockReplyBreak: attempt.blockReplyBreak,
    blockReplyChunking: attempt.blockReplyChunking,
    onPartialReply: attempt.onPartialReply,
    onAssistantMessageStart: attempt.onAssistantMessageStart,
    onCommentaryText: attempt.onCommentaryText,
    onAgentEvent: attempt.onAgentEvent,
    onExecutionPhase: attempt.onExecutionPhase,
    onToolStreamBoundary: attempt.onToolStreamBoundary,
    enforceFinalTag: attempt.enforceFinalTag,
    silentExpected: attempt.silentExpected,
    suppressLiveStreamOutput:
      attempt.suppressLiveStreamOutput || Boolean(attempt.completionCheck?.memoryScribe),
    config: attempt.config,
    clientCaps: attempt.clientCaps,
    sessionPersistence: attempt.sessionPersistence,
    currentChannelId: attempt.currentChannelId,
    currentMessagingTarget: attempt.currentMessagingTarget,
    currentMessageId: attempt.currentMessageId,
    replyToMode: attempt.replyToMode,
    hasRepliedRef: attempt.hasRepliedRef,
    internalEvents: attempt.internalEvents,
    compactionCountOwner: attempt.compactionCountOwner,
    onContextAccountingEvent: attempt.onContextAccountingEvent,
    builtinToolNames: agentSession.builtinToolNames,
    coreBuiltinToolNames: agentSession.coreBuiltinToolNames,
    replaySafeToolNames: agentSession.replaySafeToolNames,
    codeModeExecToolNames: agentSession.codeModeExecToolNames,
    sourceReplyCapableToolNames: agentSession.sourceReplyCapableToolNames,
    sideEffectToolOwners: agentSession.sideEffectToolOwners,
    toolUsageRecorder: attempt.toolUsageRecorder,
    toolUsageIdsByName: agentSession.toolUsageIdsByName,
    trustedLocalMediaToolNames: agentSession.trustedLocalMediaToolNames,
    session: activeSession,
    toolSearchCatalogRef: input.toolSearchCatalogRef,
    getUserTranscriptContexts: input.getUserTranscriptContexts,
    onModelUsage: input.onModelUsage,
    messageChannel: input.runtimeChannel,
    hookRunner: getGlobalHookRunner() ?? undefined,
    reasoningMode: attempt.reasoningLevel ?? "off",
    thinkingLevel: attempt.thinkLevel,
    hasDeliveredMessageToolOnlySourceReply: agentSession.hasDeliveredSourceReply,
    onDeliveredMessageToolOnlySourceReply: agentSession.markSourceReplyDelivered,
    trajectoryRecorder: input.trajectoryRecorder,
    onBlockReply: input.onBlockReply,
    onBlockReplyFlush: input.onBlockReplyFlush,
    onBeforeTerminalDelivery,
    deferTerminalDelivery:
      shouldRunBeforeAgentFinalize === true || completionCheck?.deferTerminalDelivery === true,
    terminalLifecyclePhase: attempt.deferTerminalLifecycle ? "finishing" : "end",
    isTerminalAborted: () => input.getRunState().aborted,
    resolveTerminalStopReason: () =>
      isAgentRunRestartAbortReason(input.runAbortController.signal.reason)
        ? AGENT_RUN_RESTART_ABORT_STOP_REASON
        : undefined,
    onBeforeLifecycleTerminal: async () => {
      if (!deferredLifecycleOwner) {
        clearActiveRun();
      }
    },
    providerOwner: getModelProviderRuntimePluginHandle(attempt.model)?.plugin,
    currentAccountId: attempt.agentAccountId,
    currentThreadId: attempt.currentThreadTs,
    agentId: input.hookAgentId,
  });
  const unsubscribeToolInterruption = activeSession.agent.subscribeToolInterruptionStatus(() => {
    if (attempt.sessionKey && activeSession.agent.hasPendingSteeringMessage(() => true)) {
      emitSessionLifecycleEvent({
        sessionKey: attempt.sessionKey,
        agentId: input.hookAgentId,
        reason: "agent.input.steering",
        scope: "runtime",
      });
    }
  });
  const unsubscribe = admission.bindStreamUnsubscribe(() => {
    unsubscribeToolInterruption();
    return streamSubscription.unsubscribe();
  });
  const subscription = { ...streamSubscription, unsubscribe };

  const toolSearchCatalogExecutor = createSubscribedToolSearchExecutor({
    attempt,
    runSignal: input.runAbortController.signal,
    sessionManager: activeSession.sessionManager,
    subscription,
    isCurrent: () => isCurrentRegistration() && !input.getRunState().aborted,
    isReplaySafeTool: input.isReplaySafeTool,
    nestedToolActivityState: input.nestedToolActivityState,
  });

  let externalAbortAccepted = false;
  const abortActiveRunExternally = (reason?: "user_abort" | "restart" | "superseded") => {
    if (externalAbortAccepted) {
      return;
    }
    externalAbortAccepted = true;
    input.markExternalAbort();
    attempt.onDeferredLifecycleAbort?.(reason);
    attempt.onAttemptAbort?.();
    const abortReason =
      reason === "restart"
        ? createAgentRunRestartAbortError()
        : reason === "superseded"
          ? createAgentRunSupersededAbortError()
          : undefined;
    input.abortRun(false, abortReason);
  };
  const isCurrentRegistration = () =>
    registration !== undefined &&
    isCurrentEmbeddedRunAttachment(registration) &&
    ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.get(attempt.runId) === registration;
  const hasCurrentRegistration = () => {
    registration?.toolAuthority?.assertActive();
    return isCurrentRegistration();
  };
  const ceiling = readRunOperatorAuthority(attempt)?.participationCeiling;
  const canInject = () =>
    !moved.signal.aborted && !ceiling && isSteeringAdmissionOpen() && hasCurrentRegistration();
  const instance = attempt.admittedRunContext?.operationalRunInstance;
  const runContext = getAgentRunContext(attempt.runId);
  const supportsUserReplyPromotion =
    instance !== undefined &&
    runContext?.delegatedAuthority?.operationalRunInstance === instance &&
    !(runContext.isControlUiVisible === false && runContext.projectSessionMessages === false);
  const recordUserReply = (options: EmbeddedAgentQueueMessageOptions | undefined) => {
    const isUserReply = options?.isInboundUserReply ?? options?.isInboundUserMessage;
    if (!options || !isUserReply || options.terminalReplyExpectation === "optional") {
      return;
    }
    if (
      !supportsUserReplyPromotion ||
      !attempt.replyOperation ||
      getAgentRunContext(attempt.runId) !== runContext
    ) {
      throw new Error("Accepted user input lost its reply owner");
    }
    markReplyOperationUserReplyAccepted(
      attempt.replyOperation,
      options.terminalReplyExpectation === "result-required" ||
        attempt.inputProvenance?.kind === "internal_system"
        ? "result-required"
        : "required",
    );
  };
  const composeInjectionGuard = (assertCurrent?: () => void) => () => {
    assertCurrent?.();
    return canInject();
  };
  const questionAuthority = (
    assertCurrent: (() => void) | undefined,
    kind: InputAuthority["kind"],
    toolAuthorityPreparation?: ReplyToolAuthorityPreparation,
  ): InputAuthority => ({
    kind,
    toolAuthorityPreparation,
    assertCurrent: () => {
      if (!composeInjectionGuard(assertCurrent)()) {
        throw new MessageInjectionClosedError();
      }
    },
  });
  const queueMessage = async (
    text: string,
    options?: EmbeddedAgentQueueMessageOptions,
    assertCurrent?: () => void,
    authorityKind: InputAuthority["kind"] = assertCurrent ? "source-bound" : "run",
    prepareCurrent?: () => Promise<void>,
    toolAuthorityPreparation?: ReplyToolAuthorityPreparation,
  ) => {
    if (
      attempt.thinkLevel === "persistent" &&
      options?.media &&
      !fitsReadAudioTurn(input.runAbortController.signal, options.media)
    ) {
      throw new MessageInjectionTargetUnavailableError(
        "This recording does not fit in the current audio allowance. Send it in a new turn.",
      );
    }
    const recording = readUnsentRecording(options?.userTurnTranscriptRecorder);
    if (recording && !(await recordingMatchesAttempt(recording, attempt, input.hookAgentId))) {
      throw new MessageInjectionPolicyMismatchError("execution-settings-changed");
    }
    const canInjectMessage = composeInjectionGuard(assertCurrent);
    if (!canInjectMessage()) {
      throw new MessageInjectionClosedError();
    }
    const steer =
      options?.isInboundUserMessage && options.waitForTranscriptCommit
        ? (options.queueIdentity ?? crypto.randomUUID())
        : undefined;
    if (steer) {
      pendingSteers.add(steer);
    }
    activeQueueAdmissions++;
    try {
      if (options?.steeringMode) {
        activeSession.agent.steeringMode = options.steeringMode;
      }
      return await steerActiveSessionWithOptionalDeliveryWait(
        activeSession,
        text,
        steer ? { ...options, queueIdentity: steer } : options,
        attempt.sessionKey,
        canInjectMessage,
        questionAuthority(assertCurrent, authorityKind, toolAuthorityPreparation),
        prepareCurrent,
        supportsUserReplyPromotion ? () => recordUserReply(options) : undefined,
        steer
          ? {
              closedSignal: AbortSignal.any([admission.closedSignal, moved.signal]),
              withdrawnMail: admission.withdrawnMail,
            }
          : admission,
      );
    } finally {
      if (steer) {
        pendingSteers.delete(steer);
      }
      activeQueueAdmissions--;
    }
  };
  const claimPendingUserInputAnswer = (
    text: string,
    options?: EmbeddedAgentQueueMessageOptions,
    assertCurrent?: () => void,
    authorityKind: InputAuthority["kind"] = assertCurrent ? "source-bound" : "run",
    preparation?: ReplyToolAuthorityPreparation,
  ) =>
    claimEmbeddedPendingUserInputAnswer(
      text,
      options,
      attempt.sessionKey,
      composeInjectionGuard(assertCurrent),
      questionAuthority(assertCurrent, authorityKind, preparation),
    ).then((accepted) => {
      if (accepted && supportsUserReplyPromotion) {
        recordUserReply(options);
      }
      return accepted;
    });
  const cancelPendingUserInput = (
    resolvedBy: string,
    assertCurrent?: () => void,
    authorityKind: InputAuthority["kind"] = assertCurrent ? "source-bound" : "run",
    preparation?: ReplyToolAuthorityPreparation,
  ) =>
    cancelPendingAgentQuestionForSession({
      sessionKey: attempt.sessionKey,
      resolvedBy,
      authority: questionAuthority(assertCurrent, authorityKind, preparation),
    });
  const messageInjection = {
    version: 2 as const,
    supportsDeferredContext: true,
    isAvailable: canInject,
    steerNow: createPendingSteerToolControl(activeSession, canInject),
    queueMessage,
    claimPendingUserInputAnswer,
    cancelPendingUserInput,
    queueMessageAsync: (text, options, preparation, kind) =>
      queueMessage(
        text,
        options,
        preparation.assertCurrent,
        kind,
        preparation.prepareCurrent,
        preparation,
      ),
    claimPendingUserInputAnswerAsync: (text, options, preparation, kind) =>
      claimPendingUserInputAnswer(text, options, preparation.assertCurrent, kind, preparation),
    cancelPendingUserInputAsync: (resolvedBy, preparation, kind) =>
      cancelPendingUserInput(resolvedBy, preparation.assertCurrent, kind, preparation),
  } satisfies NonNullable<AttemptStreamQueueHandle["messageInjectionV2"]>;
  const canApplyPermissionMode = () =>
    admission.accepting && !input.runAbortController.signal.aborted && isCurrentRegistration();
  const backgroundCapacity = prepareBackgroundCapacityMove();
  const canMoveToBackground = () =>
    isSteeringAdmissionOpen() &&
    isCurrentRegistration() &&
    activeQueueAdmissions === pendingSteers.size &&
    (pendingSteers.size
      ? Array.from(pendingSteers).every((id) =>
          activeSession.agent.hasPendingSteeringMessage(
            (message) => getSteeringMessageIdentity(message) === id,
          ),
        )
      : !activeSession.agent.hasQueuedMessages()) &&
    !subscription.isCompacting() &&
    input.background?.available() === true &&
    backgroundCapacity.available();
  const queueHandle: AttemptStreamQueueHandle = {
    kind: "embedded",
    runId: attempt.runId,
    canMoveToBackground,
    backgroundShellWriter: input.background?.backgroundShellWriter,
    moveToBackground: () =>
      canMoveToBackground() &&
      backgroundCapacity.move(() => {
        detachPromptCacheObservation(attempt);
        moved.abort();
        return true;
      }),
    permissionChangeOwner: attempt.permissionChange?.owner,
    diagnosticOwner: input.diagnosticOwner,
    closeDiagnostics: () => closeDiagnosticEmbeddedRunOwner(input.diagnosticOwner),
    startedAtMs: attempt.startedAtMs,
    get toolAuthorityFingerprint() {
      return attempt.toolAuthorityFingerprint;
    },
    applyPermissionMode: applyPermissionMode
      ? async (mode, revokeApprovals) => {
          if (!canApplyPermissionMode()) {
            return false;
          }
          if ((attempt.permissionMode ?? null) === mode) {
            return true;
          }
          try {
            await applyPermissionMode(mode, revokeApprovals);
            return canApplyPermissionMode();
          } catch (error) {
            input.abortRun(false, error);
            throw error;
          }
        }
      : undefined,
    claimPendingUserInputAnswer,
    cancelPendingUserInput,
    queueMessage,
    messageInjection,
    messageInjectionV2: messageInjection,
    isStreaming: () => activeSession.isStreaming,
    readSessionForkContext: () =>
      isCurrentRegistration() ? readSessionForkContext(attempt) : undefined,
    isAborted: () => input.getRunState().aborted,
    isStopped: isRunStopped,
    isCompacting: () => subscription.isCompacting(),
    supportsTranscriptCommitWait: true,
    supportsQueueMessageImages: true,
    supportsQueueMessageAudio: input.supportsNativeAudio,
    sourceReplyDeliveryMode: attempt.sourceReplyDeliveryMode,
    get terminalReplyExpectation() {
      return resolveReplyExpectation(attempt);
    },
    supportsUserReplyPromotion,
    taskSuggestionDeliveryMode: attempt.taskSuggestionDeliveryMode,
    recoverStalledModelCall: recoverStalledModelCall
      ? () => {
          if (stalledModelRecoveryAccepted) {
            return (
              !externalAbortAccepted && !attempt.abortSignal?.aborted && isCurrentRegistration()
            );
          }
          stalledModelRecoveryAccepted =
            isSteeringAdmissionOpen() &&
            !subscription.isCompacting() &&
            countActiveToolExecutions(attempt.runId) === 0 &&
            hasCurrentRegistration() &&
            recoverStalledModelCall();
          return stalledModelRecoveryAccepted;
        }
      : undefined,
    cancel: abortActiveRunExternally,
    abort: abortActiveRunExternally,
  };
  attachActiveEmbeddedRun(
    attempt.sessionId,
    queueHandle,
    attempt.sessionKey,
    attempt.sessionFile,
    input.hookAgentId,
    attempt.replyOperation,
    attempt.lifecycleGeneration ?? captureAgentRunLifecycleGeneration(attempt.runId),
  );
  const registration = getEmbeddedRunAttachment(queueHandle);
  if (registration) {
    registration.runCleanupSettlement = attempt.runCleanupSettlement;
  }
  if (attempt.deferTerminalLifecycle && attempt.onDeferredLifecycleOwner) {
    deferredLifecycleOwner = createEmbeddedAttemptDeferredLifecycleOwner({
      runId: attempt.runId,
      sessionId: attempt.sessionId,
      diagnosticOwner: input.diagnosticOwner,
      onRetryWaitCompleted: () => attempt.replyOperation?.recordActivity(),
      isCurrent: () =>
        registration?.delegatedAuthority !== undefined &&
        validateAgentRunDelegatedAuthority(registration.delegatedAuthority) &&
        isCurrentRegistration(),
      trajectoryRecorder: input.trajectoryRecorder ?? null,
      clearActiveRun: () => {
        try {
          unsubscribe();
        } finally {
          clearActiveRun();
        }
      },
    });
    try {
      attempt.onDeferredLifecycleOwner(deferredLifecycleOwner);
    } catch (error) {
      void deferredLifecycleOwner.discard();
      throw error;
    }
  }

  return {
    subscription,
    queueHandle,
    registration,
    deferredLifecycleOwner,
    toolSearchCatalogExecutor,
    getBeforeAgentFinalizeRevisionReason: () => beforeAgentFinalizeRevisionReason,
    getBeforeAgentFinalizeRevisionEntryId: () => beforeAgentFinalizeRevisionEntryId,
    getFinalPresentation: (assistant: AssistantHistoryMessage | undefined) =>
      assistant && finalPresentationCandidate?.assistant === assistant
        ? finalPresentationCandidate.presentation
        : undefined,
    stopAcceptingSteerMessages: admission.stop,
    withdrawnMail: admission.withdrawnMail,
  };
}
