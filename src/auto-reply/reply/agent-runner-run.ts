import { randomUUID } from "node:crypto";
import { resolveDefaultAgentId } from "../../agents/agent-scope-config.js";
import {
  isRequiredReplyExpectation,
  resolveReplyCompletion,
} from "../../agents/reply-completion.js";
import { isUserInitiatedAgentRunAbortReason } from "../../agents/run-termination.js";
import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import { isChannelRunAuthorizationError } from "../../channels/message-access/run-authorization-error.js";
import { logVerbose } from "../../globals.js";
import {
  assertAgentRunLifecycleGenerationCurrent,
  getAgentEventLifecycleGeneration,
} from "../../infra/agent-events.js";
import { measureDiagnosticsTimelineSpan } from "../../infra/diagnostics-timeline.js";
import { diagnosticLogger } from "../../logging/diagnostic-runtime.js";
import {
  getGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { registerReplyOperationCompactionReplay } from "../../sessions/reply-operation-compaction-replay.js";
import {
  markSessionControllerInputQueuedBehindStuckRun,
  notifySessionControllerInputSteering,
} from "../../sessions/session-controller.mailbox-source.js";
import {
  claimSessionControllerInput,
  releaseSessionControllerClaim,
  submitSessionControllerInput,
  type SessionControllerMailboxClaim,
} from "../../sessions/session-controller.mailbox.js";
import { hasReplySteeringRequesterMismatch } from "../../sessions/session-controller.message-join.js";
import { captureReplyOperationSessionReader } from "../../sessions/session-controller.session-reader.js";
import {
  isReplyOperationCleanupExhausted,
  runAfterReplyOperationClear,
} from "../../sessions/session-controller.state.js";
import { isExplicitFollowupCommandTurn } from "../command-turn-context.js";
import { markReplyPayloadForSourceSuppressionDelivery } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import {
  BLOCK_REPLY_SEND_TIMEOUT_MS,
  cleanupReplyAgentRun,
  handleReplyAgentRunError,
  type RunReplyAgentParams,
  scheduleFollowupDrainAfterReplyOperationClear,
} from "./agent-runner-core.js";
import {
  continueStalledReplyTurn,
  executePreparedReplyAgentRun,
  prependCompactionNotices,
} from "./agent-runner-execute.js";
import { createShouldEmitToolOutput, createShouldEmitToolResult } from "./agent-runner-helpers.js";
import {
  prepareReplyRunOptions,
  prepareReplyRunPresentation,
} from "./agent-runner-presentation.js";
import { runReplyQuestionInput } from "./agent-runner-question-input.js";
import { touchQueuedReplySessionActivity } from "./agent-runner-session-activity.js";
import {
  runActiveReplySteer,
  yieldPlanFollowupToQueuedInput,
} from "./agent-runner-steer-adoption.js";
import { createFollowupRunner, createFollowupTyping } from "./followup-runner.js";
import { REPLY_RUN_STILL_SHUTTING_DOWN_TEXT } from "./get-reply-run-queue.js";
import { resolveActiveRunQueueAction } from "./queue-policy.js";
import {
  completeFollowupRunLifecycle,
  enqueueFollowupRun,
  scheduleFollowupDrain,
} from "./queue.js";
import { refuseCollaborativeSteering } from "./queue/lifecycle.js";
import { bindReplyOperationQueueDisposition, resolveFollowupAbortSignal } from "./queue/types.js";
import { prepareReplyAgentTurn } from "./reply-agent-turn-preparation.js";
import { createReplyInputAdmission } from "./reply-input-admission.js";
import { resolveReplyOperationAbortReason } from "./reply-operation-abort.js";
import * as replyRunState from "./reply-operation-run-state.js";
import { bindReplyOperationTyping } from "./reply-run-typing.js";
import { enqueueReplySourceAdmission } from "./reply-source-admission.js";
import { bindReplySourceToFollowup, retireUnadoptedReplySource } from "./reply-source-binding.js";
import { prepareReplyRunToolAuthority } from "./reply-tool-authority.js";
import { runWithReplyOperationLifecycleAdmission } from "./reply-turn-admission-lifecycle.js";
import { resolveReplyTurnKind } from "./reply-turn-kind.js";
import { createReplyTurnRotationEvidence } from "./reply-turn-rotation.js";
import { resolveRoutedDeliveryThreadId } from "./routed-delivery-thread.js";
import {
  resolveEffectiveRunTerminalReplyExpectation,
  resolveSourceReplyExpectation,
} from "./source-reply-delivery-mode.js";
import { readChannelSourceTurnId } from "./source-turn-id.js";
import { createTypingSignaler } from "./typing-mode.js";
export async function runReplyAgent(
  params: RunReplyAgentParams,
): Promise<ReplyPayload | ReplyPayload[] | undefined> {
  const {
    followupRun,
    queueKey,
    resolvedQueue,
    shouldSteer,
    shouldFollowup,
    hasQueuedFollowups = false,
    isActive,
    isRunActive,
    opts,
    typing,
    sessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    defaultModel,
    resolvedVerboseLevel,
    toolProgressDetail,
    isNewSession,
    blockStreamingEnabled,
    sessionCtx,
    typingMode,
    resetTriggered = false,
    replyOperation: providedReplyOperation,
  } = params;
  followupRun.run.agentId ??= resolveDefaultAgentId(followupRun.run.config);
  followupRun.turnAdoptionLifecycle ??= opts?.turnAdoptionLifecycle;
  bindReplySourceToFollowup(opts, followupRun);
  const runId = opts?.runId ?? randomUUID();
  const replayCallerSignals = [followupRun.abortSignal, opts?.abortSignal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const replayCallerAbortSignal =
    replayCallerSignals.length > 1
      ? AbortSignal.any(replayCallerSignals)
      : replayCallerSignals[0];
  const controllerInput = submitSessionControllerInput(queueKey, followupRun, resolvedQueue, {
    protocolRunId: runId,
    storePath,
  });
  let immediateClaim: SessionControllerMailboxClaim | undefined;
  const upstreamSignals = [
    controllerInput.abortSignal,
    followupRun.abortSignal,
    opts?.abortSignal,
    followupRun.turnAdoptionLifecycle?.abortSignal,
  ].filter((signal): signal is AbortSignal => signal !== undefined);
  followupRun.abortSignal =
    upstreamSignals.length > 1 ? AbortSignal.any(upstreamSignals) : upstreamSignals[0];
  const preparationResources: { stopBlockReply?: () => void } = {};
  const inputGeneration = getAgentEventLifecycleGeneration();
  try {
    const resolveGatewayContext = providedReplyOperation
      ? getGatewayContextResolver(providedReplyOperation)
      : (readChannelContextGatewayContextResolver(sessionCtx) ??
        getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext);
    let activeSessionEntry = sessionEntry;
    let activeSessionStore = sessionStore;

    const replyExpectation = (followupRun.run.terminalReplyExpectation ??=
      resolveSourceReplyExpectation({
        ctx: {
          ...sessionCtx,
          InboundEventKind: followupRun.currentInboundEventKind ?? sessionCtx.InboundEventKind,
          InputProvenance: followupRun.run.inputProvenance ?? sessionCtx.InputProvenance,
        },
        cfg: followupRun.run.config,
        scheduledAutomation: followupRun.run.scheduledAutomation !== undefined,
      }));
    const explicitFollowup = isExplicitFollowupCommandTurn(sessionCtx);
    if (explicitFollowup) {
      followupRun.disableCollectBatching = true;
    }
    const replyOperationRunState = replyRunState.resolveReplyOperationRunState(opts);
    const { runOptions: runOpts, hasVisiblePartialReply } = prepareReplyRunOptions({
      opts,
      runId: controllerInput.protocolRunId ?? runId,
      abortSignal: followupRun.abortSignal,
      onVisiblePartialReply: () =>
        controllerInput.claim?.operation?.watchdog.progress(
          "finalization",
          "reply:partial_delivered",
        ),
    });
    const effectiveReplyExpectation =
      resolveEffectiveRunTerminalReplyExpectation(followupRun.run, replyExpectation) ??
      replyExpectation;
    if (replyOperationRunState && isRequiredReplyExpectation(effectiveReplyExpectation)) {
      replyOperationRunState.continueStalledTurn = () => false;
    }
    if (replyOperationRunState) {
      replyOperationRunState.replyCompletion = resolveReplyCompletion(
        effectiveReplyExpectation,
        "empty",
      );
    }
    followupRun.replyOperationRunStates = replyOperationRunState
      ? [replyOperationRunState]
      : undefined;
    const traceAttributes = {
      provider: followupRun.run.provider,
      hasSessionKey: Boolean(sessionKey ?? followupRun.run.sessionKey),
      queueMode: resolvedQueue.mode,
      isActive,
      blockStreamingEnabled,
    };
    const traceAgentPhase = <T>(name: string, run: () => Promise<T> | T): Promise<T> =>
      measureDiagnosticsTimelineSpan(name, run, {
        phase: "agent-turn",
        config: followupRun.run.config,
        attributes: traceAttributes,
      });
    const sourceTurnId = readChannelSourceTurnId(sessionCtx);
    const effectiveShouldSteer = !resetTriggered && shouldSteer;
    const isActiveSteer = effectiveShouldSteer && isActive;
    const messageInjectionDisposition = opts?.messageInjectionDisposition ?? "none";
    const activeReplyOperation = controllerInput.mailbox.owner.active;
    const steeringRequesterMismatch =
      isActiveSteer && hasReplySteeringRequesterMismatch(followupRun, activeReplyOperation);
    const collaborationBlocked = messageInjectionDisposition === "collaborative-steering-disabled";
    if (
      collaborationBlocked &&
      followupRun.run.config.messages?.queue?.collaborativeSteeringFallback === "reject"
    ) {
      try {
        await refuseCollaborativeSteering(followupRun, replyOperationRunState);
      } finally {
        typing.cleanup();
      }
      return undefined;
    }
    const shouldQueueUnavailableSteer =
      isActiveSteer &&
      (collaborationBlocked ||
        messageInjectionDisposition === "rejected" ||
        (messageInjectionDisposition === "none" && !activeReplyOperation));
    const typingSignals = createTypingSignaler({
      typing,
      mode: typingMode,
    });
    const questionInput: Awaited<ReturnType<typeof runReplyQuestionInput>> =
      steeringRequesterMismatch && activeReplyOperation
        ? { handled: false }
        : await runReplyQuestionInput(params);
    if (questionInput.handled) {
      typing.cleanup();
      return questionInput.payload;
    }

    const questionRequesterMismatch = questionInput.requesterMismatch === true;

    const toolResultOptions = {
      getVerboseLevel: () =>
        (sessionKey ? activeSessionStore?.[sessionKey]?.verboseLevel : undefined) ??
        activeSessionEntry?.verboseLevel,
      resolvedVerboseLevel,
      verboseLevelOverride: followupRun.run.verboseLevelOverride,
    };
    const shouldEmitToolResult =
      opts?.forceToolResultProgress && opts.onToolResult
        ? () => true
        : createShouldEmitToolResult(toolResultOptions);
    const blockReplyTimeoutMs = opts?.blockReplyTimeoutMs ?? BLOCK_REPLY_SEND_TIMEOUT_MS;
    const touchActiveSessionEntry = () =>
      touchQueuedReplySessionActivity(
        { ...params, sessionStore: activeSessionStore },
        activeSessionEntry,
        (entry) => {
          activeSessionEntry = entry;
        },
      );

    const queuedRunFollowupTurn = createFollowupRunner({
      resolveGatewayContext,
      opts,
      typingMode,
      sessionEntry: activeSessionEntry,
      sessionStore: activeSessionStore,
      sessionKey,
      storePath,
      defaultModel,
      toolProgressDetail,
    });

    if (messageInjectionDisposition === "accepted") {
      if (replyOperationRunState) {
        replyOperationRunState.admission = { status: "accepted", mode: "steer" };
      }
      typing.cleanup();
      return undefined;
    }

    if (
      isActiveSteer &&
      !shouldQueueUnavailableSteer &&
      !questionRequesterMismatch &&
      messageInjectionDisposition === "none"
    ) {
      bindReplyOperationQueueDisposition(followupRun, replyOperationRunState);
      const result = await runActiveReplySteer({
        steeringIntent: params.steeringIntent,
        followupRun,
        opts,
        providedReplyOperation: activeReplyOperation,
        queueKey,
        replyOperationRunState,
        resolvedQueue,
        sourceTurnId,
        runFollowup: queuedRunFollowupTurn,
        sessionCtx,
        sessionKey,
        sessionEntry: activeSessionEntry,
        storePath,
        touchActiveSessionEntry,
        typingSignals,
      });
      typing.cleanup();
      return result === "handled" ? undefined : result;
    }

    const activeRunQueueAction = resolveActiveRunQueueAction({
      hasQueuedFollowups,
      interrupt: resolvedQueue.mode === "interrupt",
      isActive: isActive || questionRequesterMismatch,
      shouldFollowup: shouldFollowup || shouldQueueUnavailableSteer || questionRequesterMismatch,
      resetTriggered,
    });
    if (activeRunQueueAction === "enqueue-followup") {
      if (followupRun.run.scheduledAutomation) {
        const rotations = createReplyTurnRotationEvidence({
          sessionKey: sessionKey ?? followupRun.run.sessionKey ?? "",
          controller: controllerInput.mailbox.owner,
          activeAtAdmission: activeReplyOperation,
        });
        const waiting = rotations.observeAdmission();
        followupRun.queuedRotationEvidence = () => {
          waiting.recordCompletions();
          return rotations;
        };
        void controllerInput.settlement.promise.then(waiting.dispose, waiting.dispose);
      }
      bindReplyOperationQueueDisposition(followupRun, replyOperationRunState);
      const enqueued = await enqueueReplySourceAdmission({
        options: explicitFollowup ? opts : undefined,
        input: controllerInput,
        followupRun,
        runId,
        assertCurrent: () => assertAgentRunLifecycleGenerationCurrent(inputGeneration),
        enqueue: () =>
          enqueueFollowupRun(
            queueKey,
            followupRun,
            resolvedQueue,
            "message-id",
            queuedRunFollowupTurn,
            false,
          ),
      });
      if (shouldQueueUnavailableSteer) {
        if (
          enqueued &&
          controllerInput.steer?.timing === "after-tool" &&
          messageInjectionDisposition !== "none"
        ) {
          notifySessionControllerInputSteering(controllerInput);
        }
        const supersededPlanFollowup =
          enqueued && yieldPlanFollowupToQueuedInput(followupRun, activeReplyOperation);
        diagnosticLogger.warn("steering rejected; applying follow-up policy", {
          reason:
            messageInjectionDisposition === "rejected"
              ? (opts?.messageInjectionRejection?.reason ?? "runtime_rejected")
              : providedReplyOperation
                ? "source-operation-pending"
                : "reply-owner-ended",
          ...(opts?.messageInjectionRejection?.runtimeReason
            ? { runtimeReason: opts.messageInjectionRejection.runtimeReason }
            : {}),
          ...(opts?.messageInjectionRejection?.errorMessage
            ? { error: opts.messageInjectionRejection.errorMessage.slice(0, 512) }
            : {}),
          ...(supersededPlanFollowup ? { superseded: "plan-followup" } : {}),
          disposition: enqueued
            ? "followup-queued"
            : replyOperationRunState?.admission?.status === "skipped" &&
                replyOperationRunState.admission.reason === "queue-cap"
              ? "skipped-queue-cap"
              : "followup-not-enqueued",
          channel:
            followupRun.originatingChannel ??
            followupRun.run.messageProvider ??
            sessionCtx.Provider,
          sessionKey: sessionKey ?? followupRun.run.sessionKey,
          runId: opts?.runId,
        });
      }
      if (!enqueued) {
        typing.cleanup();
        return undefined;
      }
      replyRunState.recordReplyFollowupAdmission(replyOperationRunState, {
        explicitFollowup,
        requesterMismatch: questionRequesterMismatch,
        collaborationBlocked,
        unavailableSteer:
          effectiveShouldSteer && (isActive || messageInjectionDisposition === "rejected"),
        followupRun,
      });
      const queuedOperationOwner =
        controllerInput.mailbox.owner.active ?? activeReplyOperation ?? providedReplyOperation;
      if (
        replyOperationRunState &&
        queuedOperationOwner &&
        isReplyOperationCleanupExhausted(queuedOperationOwner)
      ) {
        replyOperationRunState.queuedBehindStuckRun = true;
        markSessionControllerInputQueuedBehindStuckRun(controllerInput);
      }
      if (queuedOperationOwner) {
        scheduleFollowupDrainAfterReplyOperationClear({
          operation: queuedOperationOwner,
          queueKey,
          runFollowup: queuedRunFollowupTurn,
        });
      } else {
        scheduleFollowupDrain(queueKey, queuedRunFollowupTurn, controllerInput.mailbox.owner);
      }
      const queuedBehindActiveRun = (await isRunActive?.()) === true;
      await touchActiveSessionEntry();
      typing.cleanup();
      if (queuedBehindActiveRun && queuedOperationOwner) {
        const queuedTyping = createFollowupTyping(opts, followupRun);
        runAfterReplyOperationClear(queuedOperationOwner, queuedTyping.cleanup);
        void controllerInput.settlement.promise.then(queuedTyping.cleanup, queuedTyping.cleanup);
        await createTypingSignaler({ typing: queuedTyping, mode: typingMode }).signalToolStart();
      }
      return undefined;
    }

    const replySessionKey = sessionKey ?? followupRun.run.sessionKey;
    const replyRouteThreadId = resolveRoutedDeliveryThreadId({
      ctx: sessionCtx,
      sessionKey: replySessionKey,
    });
    const replyTurnKind = resolveReplyTurnKind(opts);
    const rotationEvidence = providedReplyOperation
      ? undefined
      : createReplyTurnRotationEvidence({
          sessionKey: replySessionKey ?? "",
          controller: controllerInput.mailbox.owner,
        });
    let callerOwnedReplyOperation = providedReplyOperation;
    const pendingCompactionNotices: ReplyPayload[] = [];
    const preparation = await prepareReplyAgentTurn({
      queued: followupRun,
      defaults: {
        resolveGatewayContext,
        opts: runOpts,
        typing,
        typingMode,
        sessionEntry: activeSessionEntry,
        sessionStore: activeSessionStore,
        sessionKey,
        storePath,
        defaultModel,
        toolProgressDetail,
      },
      kind: replyTurnKind,
      resetTriggered,
      routeThreadId: replyRouteThreadId,
      providedReplyOperation,
      rotationEvidence,
      claimSource: providedReplyOperation
        ? undefined
        : async () => {
            const observation = rotationEvidence?.observeAdmission();
            try {
              immediateClaim = await claimSessionControllerInput(followupRun);
              return immediateClaim;
            } catch (error) {
              if (!resolveFollowupAbortSignal(followupRun)?.aborted) {
                throw error;
              }
              return undefined;
            } finally {
              observation?.dispose();
            }
          },
      onOperationOwned: (operation) => {
        if (providedReplyOperation) {
          immediateClaim = controllerInput.claim;
        }
        if (!providedReplyOperation && opts?.onReplyOperationOwned?.(operation) === true) {
          callerOwnedReplyOperation = operation;
          return true;
        }
        return Boolean(providedReplyOperation);
      },
      configure: (cfg) => {
        const presentation = prepareReplyRunPresentation(params, cfg, blockReplyTimeoutMs);
        preparationResources.stopBlockReply = presentation.blockReplyPipeline?.stop;
        return presentation;
      },
      signalRunStart: typingSignals.signalRunStart,
    });
    if (preparation.kind === "skipped") {
      if (preparation.operation && preparation.operation !== callerOwnedReplyOperation) {
        preparation.operation.complete();
      }
      if (replyOperationRunState) {
        replyOperationRunState.admission = {
          status: "skipped",
          reason:
            preparation.reason === "goal-inactive" ? "lifecycle-invalidated" : preparation.reason,
        };
      }
      preparationResources.stopBlockReply?.();
      typing.cleanup();
      if (preparation.reason !== "active-run" || replyTurnKind !== "visible") {
        return undefined;
      }
      return markReplyPayloadForSourceSuppressionDelivery({
        text: REPLY_RUN_STILL_SHUTTING_DOWN_TEXT,
      });
    }
    if (replyOperationRunState) {
      replyOperationRunState.admission = { status: "owned" };
    }
    const turn = preparation.turn;
    runOpts.runId = turn.runId;
    Object.assign(followupRun, turn.queued);
    activeSessionEntry = turn.session.current();
    activeSessionStore = turn.sessionStore;
    const replyOperation = turn.operation;
    const {
      cfg,
      replyToChannel,
      replyToMode,
      applyReplyToMode,
      replyMediaContext,
      blockReplyPipeline,
    } = preparation.configured;
    const resolveVisibleReplyDelivery = async () => {
      try {
        await blockReplyPipeline?.flush({ force: true });
      } catch (flushError) {
        logVerbose(
          `failed to flush streamed reply blocks before surfacing run failure: ${String(flushError)}`,
        );
      }
      return hasVisiblePartialReply() || blockReplyPipeline?.didStream() === true;
    };
    bindReplyOperationTyping(replyOperation, typing);
    const stopSourceReplyObservation = replyOperation.onSourceReplyDelivered(() => {
      if (followupRun.run.sourceReplyDeliveryMode !== "message_tool_only") {
        return;
      }
      try {
        void Promise.resolve(runOpts?.onObservedReplyDelivery?.()).catch(logObservedDeliveryError);
      } catch (error) {
        logObservedDeliveryError(error);
      }
    });
    let runFollowupTurn = queuedRunFollowupTurn;
    let shouldDrainQueuedFollowupsAfterClear = false;
    const returnWithQueuedFollowupDrain = <T>(value: T): T => {
      shouldDrainQueuedFollowupsAfterClear = true;
      return value;
    };
    if (replyOperationRunState && isRequiredReplyExpectation(replyExpectation)) {
      replyOperationRunState.continueStalledTurn = (guidance, owner = replyOperation) =>
        owner === replyOperation &&
        continueStalledReplyTurn({
          followupRun,
          queueKey,
          resolvedQueue,
          replyOperation,
          runFollowupTurn,
          guidance,
        });
    }
    const canRegisterCompactionReplay =
      replyTurnKind === "visible" &&
      !followupRun.compactionReplayAttempted &&
      !followupRun.strandedReplyRetry &&
      !followupRun.stalledTurnRecovery &&
      !followupRun.goalContinuation &&
      !followupRun.planFollowup &&
      !followupRun.run.scheduledAutomation &&
      !followupRun.run.internalEventExecution &&
      !followupRun.run.sessionEventOrigin &&
      !followupRun.run.suppressNextUserMessagePersistence &&
      followupRun.run.messageProvider !== "heartbeat" &&
      sessionCtx.Provider !== "heartbeat";
    if (canRegisterCompactionReplay) {
      registerReplyOperationCompactionReplay(replyOperation, {
        replay: ({ nextSessionId } = {}) => {
          const userTurnPersisted =
            followupRun.userTurnTranscriptRecorder?.hasPersisted() === true;
          return enqueueFollowupRun(
            queueKey,
            {
              ...followupRun,
              controllerInput: undefined,
              controllerClaim: undefined,
              abortSignal: replayCallerAbortSignal,
              queueAbortSignal: undefined,
              turnAdoptionLifecycle: undefined,
              replyOperationRunStates: undefined,
              userTurnTranscriptRecorder: undefined,
              compactionReplayAttempted: true,
              disableCollectBatching: true,
              ...(nextSessionId ? { admissionSessionId: nextSessionId } : {}),
              run: {
                ...followupRun.run,
                ...(nextSessionId ? { sessionId: nextSessionId } : {}),
                ...(userTurnPersisted ? { suppressNextUserMessagePersistence: true } : {}),
              },
            },
            resolvedQueue,
            "none",
            runFollowupTurn,
            true,
            { position: "front", storePath },
          );
        },
      });
    }
    const { admitUserTurn, recordPendingDelivery } = createReplyInputAdmission({
      followupRun,
      replyOperation,
      runId: turn.runId,
      sourceTurnId,
      sessionKey,
      storePath,
      setEntry: (entry) => {
        activeSessionEntry = entry;
        if (activeSessionStore && sessionKey) {
          activeSessionStore[sessionKey] = entry;
        }
      },
    });
    try {
      if (preparation.kind === "observed") {
        if (replyOperationRunState) {
          replyOperationRunState.replyCompletion = resolveReplyCompletion(
            replyExpectation,
            "silent",
          );
        }
        return returnWithQueuedFollowupDrain(undefined);
      }
      if (turn.preflightError && !isChannelRunAuthorizationError(turn.preflightError)) {
        throw turn.preflightError;
      }
      await replyOperation.bindToolAuthoritySnapshotAsync(
        prepareReplyRunToolAuthority(
          followupRun,
          activeSessionEntry,
          captureReplyOperationSessionReader(replyOperation),
        ),
      );
      const executePrepared = () =>
        executePreparedReplyAgentRun({
          ...params,
          ...(turn.queued.restoredVoicePrompt
            ? {
                commandBody: turn.queued.prompt,
                transcriptCommandBody: turn.queued.transcriptPrompt,
              }
            : {}),
          activeSessionStore,
          admitUserTurn,
          recordPendingDelivery,
          applyReplyToMode,
          blockReplyPipeline,
          cfg,
          resolveVisibleReplyDelivery,
          activeIsNewSession: isNewSession,
          getActiveSessionEntry: () => activeSessionEntry,
          opts: runOpts,
          onCompactionNoticePayload: (payload) => {
            pendingCompactionNotices.push(payload);
          },
          pendingToolTasks: new Set<Promise<void>>(),
          replyMediaContext,
          replyOperation,
          replyRouteThreadId,
          replyToChannel,
          replyToMode,
          returnWithQueuedFollowupDrain,
          runFollowupTurn,
          preflightCompactionApplied: turn.preflightCompactionApplied,
          setRunFollowupTurn: (runner) => {
            runFollowupTurn = runner;
          },
          shouldEmitToolOutput: createShouldEmitToolOutput(toolResultOptions),
          shouldEmitToolResult,
          traceAgentPhase,
          typingSignals,
        });
      const result = await runWithReplyOperationLifecycleAdmission(replyOperation, executePrepared);
      return prependCompactionNotices(result, pendingCompactionNotices, replyOperation);
    } catch (error) {
      replyRunState.recordReplyOperationAgentTurn(
        followupRun.replyOperationRunStates,
        replyOperation,
      );
      if (
        turn.preflightFailurePayload &&
        (!replyOperation.abortSignal.aborted ||
          (followupRun.operatorAuthority?.signal?.aborted &&
            replyOperation.abortSignal.reason === followupRun.operatorAuthority.signal.reason &&
            !isUserInitiatedAgentRunAbortReason(replyOperation.abortSignal.reason) &&
            resolveReplyOperationAbortReason(replyOperation) === "user"))
      ) {
        replyOperation.fail("run_failed", error);
        return prependCompactionNotices(
          returnWithQueuedFollowupDrain(turn.preflightFailurePayload),
          pendingCompactionNotices,
          replyOperation,
        );
      }
      const result = await handleReplyAgentRunError(error, {
        config: cfg,
        resolveVisibleReplyDelivery,
        userTurnAccepted: followupRun.userTurnTranscriptRecorder?.hasPersisted() === true,
        replyExpectation,
        replyOperation,
        resolvedVerboseLevel,
        returnWithQueuedFollowupDrain,
        sessionCtx,
        audience: followupRun.providerFailureAudience,
      });
      return prependCompactionNotices(result, pendingCompactionNotices, replyOperation);
    } finally {
      stopSourceReplyObservation();
      try {
        await cleanupReplyAgentRun({
          blockReplyPipeline,
          releaseSourceAdmission: turn.releaseSourceAdmission,
          providedReplyOperation: callerOwnedReplyOperation,
          queueKey,
          replyOperation,
          runFollowupTurn,
          sessionKey,
          shouldDrainQueuedFollowupsAfterClear,
          typing,
        });
      } finally {
        completeFollowupRunLifecycle(followupRun);
      }
    }
  } catch (error) {
    preparationResources.stopBlockReply?.();
    typing.cleanup();
    throw error;
  } finally {
    if (immediateClaim) {
      releaseSessionControllerClaim(immediateClaim);
    }
    retireUnadoptedReplySource(controllerInput);
  }
}

function logObservedDeliveryError(error: unknown): void {
  logVerbose(`observed reply delivery callback failed: ${String(error)}`);
}
