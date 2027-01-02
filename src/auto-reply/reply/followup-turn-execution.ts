import {
  isFreshChannelCronAuthorityTurn,
  runWithCronCreatorAuthorityCapability,
} from "../../agents/cron-creator-authority-context.js";
import type { RunEntryGoalUsage } from "../../agents/embedded-agent-runner/run-entry-goal-usage.js";
import { appendCurrentInboundContext } from "../../agents/internal-runtime-context.js";
import { isRequiredReplyExpectation } from "../../agents/reply-completion.js";
import { isAgentRunDirectAbortReason } from "../../agents/run-termination.js";
import { isChannelRunAuthorizationError } from "../../channels/message-access/run-authorization-error.js";
import { isIngressAdoptionLostError } from "../../channels/message/ingress-drain-state.js";
import { settleProgressVisibilityCallbackResult } from "../../channels/progress-visibility.js";
import type { TypingMode } from "../../config/types.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { captureReplyOperationSessionReader } from "../../sessions/session-controller.state.js";
import { resolveTurnPersonalProfiles } from "../../sessions/session-participant-input.js";
import { withCurrentUserTurnInput } from "../../sessions/user-turn-transcript-runtime-context.js";
import { projectToolGrant } from "../../shared/tool-grant.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import { isFastModeAutoProgressPayload } from "../reply-payload.js";
import type { TemplateContext } from "../templating.js";
import type { VerboseLevel } from "../thinking.js";
import type { ReplyPayload } from "../types.js";
import { createAgentLifecycleTerminalBackstop } from "./agent-lifecycle-terminal.js";
import { executeAgentTurn } from "./agent-runner-execution.js";
import type { AgentTurnExecutionResult } from "./agent-runner-execution.types.js";
import {
  markAgentRunFailureReplyPayload,
  resolveAgentRunFailure,
} from "./agent-runner-failure-reply.js";
import { resolveFollowupCurrentMessageId } from "./agent-runner-utils.js";
import { resolveTurnCommentaryProgressOwner } from "./commentary-progress-owner.js";
import { runWithDispatchAbortSignal } from "./dispatch-from-config.abort.js";
import { createDispatchCommentaryProgress } from "./dispatch-from-config.commentary.js";
import { requiresDurableToolResultDelivery } from "./dispatch-from-config.payloads.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import { drainPendingToolTasks } from "./pending-tool-task-drain.js";
import { consumePendingGroupHistory } from "./queue/ambient-context.js";
import { admitFollowupRunLifecycle } from "./queue/lifecycle.js";
import { createReplyInputAdmission } from "./reply-input-admission.js";
import { resolveReplyOperationTerminationFields } from "./reply-operation-abort.js";
import { recordReplyOperationAgentTurn } from "./reply-operation-run-state.js";
import { prepareReplyRunToolAuthority } from "./reply-tool-authority.js";
import type { AdmittedFollowupTurn, FollowupRunnerParams } from "./reply-turn-admission.types.js";
import { drainFormattedSystemEvents } from "./session-system-events.js";
import { resolveFollowupReplyExpectation } from "./source-reply-delivery-mode.js";
import { resolveReplySourceTurnId, setChannelSourceTurnId } from "./source-turn-id.js";
import { isAutomaticTranscriptFollowup } from "./transcript-followup-run.js";
import { createTypingSignaler, type TypingSignaler } from "./typing-mode.js";

export type FollowupExecutionResult = {
  commentaryPayloadsEnabled: boolean;
  execution: AgentTurnExecutionResult;
  runStartedAt: number;
  sessionCtx: TemplateContext;
  pendingToolTasks: Set<Promise<void>>;
  progress: {
    drain(): Promise<void>;
  };
};

function buildFollowupTemplateContext(turn: AdmittedFollowupTurn): TemplateContext {
  const queued = turn.queued;
  const run = queued.run;
  const surface = queued.originatingChannel ?? run.messageProvider;
  const sessionKey = turn.session.kind === "session" ? turn.session.key : run.sessionKey;
  const currentMessageId = resolveFollowupCurrentMessageId(queued);
  return {
    Provider: run.messageProvider,
    Surface: surface,
    OriginatingChannel: queued.originatingChannel,
    OriginatingTo: queued.originatingTo,
    To: queued.originatingTo,
    ChatId: queued.originatingChatId,
    ...(queued.originatingDeliveryTo ? { NativeChannelId: queued.originatingChatId } : {}),
    AccountId: queued.originatingAccountId ?? run.agentAccountId,
    ChatType: queued.originatingChatType ?? run.chatType,
    SessionKey: sessionKey,
    RuntimePolicySessionKey: run.runtimePolicySessionKey ?? sessionKey,
    MessageSid: currentMessageId,
    MessageSidFull: currentMessageId,
    MessageThreadId: queued.originatingThreadId,
    ReplyToId: queued.originatingReplyToId,
    SenderId: run.senderId,
    MemberRoleIds: run.memberRoleIds,
    ChannelContext: run.channelContext,
    SenderName: run.senderName,
    SenderUsername: run.senderUsername,
    SenderE164: run.senderE164,
    GroupChannel: run.groupChannel,
    GroupSpace: run.groupSpace,
    InputProvenance: run.inputProvenance,
    InboundEventKind: queued.currentInboundEventKind,
    media: queued.media,
  };
}

function isFollowupProgressAllowed(
  turn: AdmittedFollowupTurn,
  defaults: FollowupRunnerParams,
  terminalReplyExpectation = resolveFollowupReplyExpectation(turn),
): boolean {
  return (
    turn.sendPolicy === "allow" &&
    turn.queued.currentInboundEventKind !== "room_event" &&
    (defaults.opts?.progressRequiresReply !== true ||
      isRequiredReplyExpectation(terminalReplyExpectation))
  );
}

export function resolveFollowupTypingMode(
  turn: AdmittedFollowupTurn,
  defaults: FollowupRunnerParams,
  progressAllowed = isFollowupProgressAllowed(turn, defaults),
): TypingMode {
  if (!progressAllowed || defaults.typingMode === "never") {
    return "never";
  }
  return isAutomaticTranscriptFollowup(turn.queued) ? "message" : defaults.typingMode;
}

export async function executeFollowupTurn(params: {
  turn: AdmittedFollowupTurn;
  defaults: FollowupRunnerParams;
  onToolResult: (payload: ReplyPayload) => Promise<void>;
  onCompactionNoticePayload: (payload: ReplyPayload) => Promise<void>;
  onExecRequestOwnersCaptured?: InternalGetReplyOptions["onExecRequestOwnersCaptured"];
}): Promise<FollowupExecutionResult> {
  const { turn, defaults } = params;
  const sourceOpts = defaults.opts;
  const terminalReplyExpectation = resolveFollowupReplyExpectation(turn);
  turn.queued.run.terminalReplyExpectation = terminalReplyExpectation;
  const roomEvent = turn.queued.currentInboundEventKind === "room_event";
  const deliveryAllowed = () => turn.sendPolicy === "allow" && !roomEvent;
  const progressAllowed = () => isFollowupProgressAllowed(turn, defaults, terminalReplyExpectation);
  const currentVerboseLevel = (): VerboseLevel => {
    const level =
      turn.queued.run.verboseLevelOverride ??
      turn.session.current()?.verboseLevel ??
      turn.queued.run.verboseLevel;
    return level === "on" || level === "full" ? level : "off";
  };
  const forceToolResultProgress = sourceOpts?.forceToolResultProgress === true;
  const channelToolResultProgress = forceToolResultProgress ? sourceOpts.onToolResult : undefined;
  const shouldEmitVerboseToolResult = () => {
    const level = currentVerboseLevel();
    return level === "on" || level === "full";
  };
  const shouldEmitToolResult = () =>
    progressAllowed() && (forceToolResultProgress || shouldEmitVerboseToolResult());
  const shouldEmitToolOutput = () => progressAllowed() && currentVerboseLevel() === "full";
  const shouldEmitStructuredProgress = () =>
    progressAllowed() &&
    (sourceOpts?.suppressDefaultToolProgressMessages === true || shouldEmitToolResult());
  const shouldEmitToolLifecycle = () =>
    progressAllowed() &&
    (shouldEmitStructuredProgress() || sourceOpts?.allowToolLifecycleWhenProgressHidden === true);
  const { commentaryPayloadsEnabled, draftOwnsCommentaryProgress } =
    await resolveTurnCommentaryProgressOwner({
      commentaryPayloadsEnabled: sourceOpts?.commentaryPayloadsEnabled === true,
      options: sourceOpts,
      resolveVerboseProgressVisibility: () => progressAllowed() && shouldEmitVerboseToolResult(),
      resolveVerboseProgressVisibilityAsync: async () => {
        turn.operation.abortSignal.throwIfAborted();
        return progressAllowed() && shouldEmitVerboseToolResult();
      },
    });
  turn.operation.abortSignal.throwIfAborted();
  let progressChain: Promise<void> = Promise.resolve();
  let visibleReplyDelivered = false;
  const pendingTaskFailures: { progress?: unknown; tool?: unknown } = {};
  const pendingWorkTasks = new Set<Promise<void>>();
  const trackPendingWork = (
    task: Promise<void>,
    kind: "progress" | "tool",
    releaseExecution = turn.operation.retainExecution(),
  ) => {
    const observedTask = task.catch((error: unknown) => {
      pendingTaskFailures[kind] ??= error;
      throw error;
    });
    const watcher = observedTask.finally(() => {
      pendingWorkTasks.delete(watcher);
      releaseExecution();
    });
    void watcher.catch(() => undefined);
    pendingWorkTasks.add(watcher);
  };
  const enqueueProgress = (deliver: () => Promise<void> | void): Promise<void> => {
    const releaseExecution = turn.operation.tryRetainExecution();
    if (!releaseExecution) {
      return Promise.resolve();
    }
    const deliveryTask = progressChain.then(deliver);
    progressChain = deliveryTask.catch(() => undefined);
    trackPendingWork(deliveryTask, "progress", releaseExecution);
    return progressChain;
  };
  const enqueueProgressResult = async (
    deliver: () => Promise<boolean | void> | boolean | void,
  ): Promise<boolean | void> => {
    let result: boolean | void = false;
    await enqueueProgress(async () => {
      result = await deliver();
      visibleReplyDelivered ||= result !== false;
    });
    return result;
  };
  const wrap = <T>(callback: ((value: T) => unknown) | undefined, allowed = progressAllowed) =>
    callback
      ? (value: T) =>
          enqueueProgress(async () => {
            if (allowed()) {
              await callback(value);
            }
          })
      : undefined;
  const wrapVisibility = <Args extends unknown[]>(
    callback: ((...args: Args) => Promise<boolean | void> | boolean | void) | undefined,
    allowed: (...args: Args) => boolean = progressAllowed,
  ) =>
    callback
      ? (...args: Args) =>
          enqueueProgressResult(async () => {
            if (!allowed(...args)) {
              return false;
            }
            return (await settleProgressVisibilityCallbackResult(callback(...args))).visible;
          })
      : undefined;
  const quietUntilText = isAutomaticTranscriptFollowup(turn.queued);
  const baseTypingSignals = createTypingSignaler({
    typing: defaults.typing,
    mode: resolveFollowupTypingMode(turn, defaults, progressAllowed()),
  });
  const signalExecutionActivity =
    baseTypingSignals.signalExecutionActivity ?? baseTypingSignals.signalRunStart;
  const typingSignals: TypingSignaler = {
    ...baseTypingSignals,
    signalRunStart: () => enqueueProgress(baseTypingSignals.signalRunStart),
    signalMessageStart: () => enqueueProgress(baseTypingSignals.signalMessageStart),
    signalTextDelta: (text) => enqueueProgress(() => baseTypingSignals.signalTextDelta(text)),
    signalReasoningDelta: () => enqueueProgress(baseTypingSignals.signalReasoningDelta),
    signalToolStart: () => enqueueProgress(baseTypingSignals.signalToolStart),
    signalExecutionActivity: () =>
      enqueueProgress(() =>
        quietUntilText && !defaults.typing.isActive() ? undefined : signalExecutionActivity(),
      ),
  };
  const grouped = turn.queuedToolProgress;
  const commentary =
    grouped && !draftOwnsCommentaryProgress
      ? createDispatchCommentaryProgress({
          usePlainCommentary: () => true,
          shouldSendToolSummaries: async () =>
            shouldEmitVerboseToolResult() && !sourceOpts?.suppressToolProgressMessages,
          shouldSuppressDelivery: async () => !progressAllowed(),
          isAborted: () => turn.operation.abortSignal.aborted,
          isFinalDeliveryStarted: grouped.isFinalDelivered,
          assertCurrent: () => turn.operation.abortSignal.throwIfAborted(),
          send: async (payload) => {
            const release = await grouped.acquireSourceReplySendSlot(turn.operation.abortSignal);
            try {
              if (
                !grouped.isFinalDelivered() &&
                progressAllowed() &&
                shouldEmitVerboseToolResult()
              ) {
                turn.operation.abortSignal.throwIfAborted();
                await params.onToolResult(payload);
              }
            } finally {
              release(false);
            }
          },
        })
      : undefined;
  const progressOpts: InternalGetReplyOptions = {
    ...sourceOpts,
    groupedToolProgress: Boolean(grouped),
    cronCreatorAuthorityCapability: undefined,
    sourceReplyDeliveryMode: turn.queued.run.sourceReplyDeliveryMode,
    bootstrapContextMode: turn.queued.run.bootstrapContextMode,
    cleanupBundleMcpOnRunEnd: undefined,
    scheduledAutomation: turn.queued.run.scheduledAutomation,
    internalEventExecution: turn.queued.run.internalEventExecution,
    userTurnTranscriptRecorder: turn.queued.userTurnTranscriptRecorder,
    operatorAuthority: turn.queued.operatorAuthority,
    abortSignal: turn.operation.abortSignal,
    ...projectToolGrant(turn.queued.toolsAllow),
    disableTools: turn.queued.disableTools,
    awaitSessionDiffBaseline: turn.queued.runObservers?.awaitSessionDiffBaseline,
    onAgentRunStart: turn.queued.runObservers?.onAgentRunStart,
    onPreparedAgentRunStart: turn.queued.runObservers?.onPreparedAgentRunStart,
    onAgentRunTerminalOutcome: turn.queued.runObservers?.onAgentRunTerminalOutcome,
    onModelSelected: turn.queued.runObservers?.onModelSelected,
    prepareAssistantTranscriptMessage: turn.queued.runObservers?.prepareAssistantTranscriptMessage,
    resolveReplyDelivery: turn.queued.runObservers?.resolveReplyDelivery,
    resolveReplyDeliveryFacts: turn.queued.runObservers?.resolveReplyDeliveryFacts,
    onDeliberateSilentTerminalReply: turn.queued.runObservers?.onDeliberateSilentTerminalReply,
    onExecRequestOwnersCaptured: params.onExecRequestOwnersCaptured,
    commentaryPayloadsEnabled,
    runId: turn.runId,
    onBlockReply: undefined,
    onPreparedBlockReply: undefined,
    onPartialReply: undefined,
    onAssistantMessageStart: undefined,
    onToolStart: wrapVisibility(sourceOpts?.onToolStart, shouldEmitToolLifecycle),
    onCommandOutput: wrapVisibility(sourceOpts?.onCommandOutput, shouldEmitStructuredProgress),
    onItemEvent: wrapVisibility<Parameters<NonNullable<InternalGetReplyOptions["onItemEvent"]>>>(
      commentary || sourceOpts?.onItemEvent
        ? async (item) => {
            if (
              commentary &&
              item.kind === "preamble" &&
              shouldEmitVerboseToolResult() &&
              !item.suppressDurableProgress
            ) {
              await commentary.noteCommentaryProgress(item);
              return false;
            }
            return sourceOpts?.onItemEvent?.(item);
          }
        : undefined,
      (item) =>
        item.kind === "model-wait"
          ? progressAllowed()
          : (progressAllowed() && item.kind === "preamble" && draftOwnsCommentaryProgress) ||
            shouldEmitStructuredProgress(),
    ),
    onNarrationUpdate: wrap(sourceOpts?.onNarrationUpdate),
    progressCardVisibleInChat: progressAllowed() ? sourceOpts?.progressCardVisibleInChat : false,
    onPlanUpdate: wrapVisibility(sourceOpts?.onPlanUpdate),
    onApprovalEvent: wrapVisibility(sourceOpts?.onApprovalEvent, shouldEmitStructuredProgress),
    onPatchSummary: wrapVisibility(sourceOpts?.onPatchSummary, shouldEmitStructuredProgress),
    onCompactionStart: wrapVisibility(sourceOpts?.onCompactionStart),
    onCompactionEnd: wrapVisibility(sourceOpts?.onCompactionEnd),
    onReasoningStream: wrapVisibility(sourceOpts?.onReasoningStream),
    onReasoningProgress: wrap(sourceOpts?.onReasoningProgress),
    onReasoningEnd: wrapVisibility(sourceOpts?.onReasoningEnd),
    onToolResult: async (payload) => {
      return await enqueueProgressResult(async () => {
        await commentary?.flushPendingCommentaryProgress();
        const requiresDurableToolResult = requiresDurableToolResultDelivery(payload);
        if (!deliveryAllowed() || (!requiresDurableToolResult && !progressAllowed())) {
          return false;
        }
        if (sourceOpts?.suppressToolProgressMessages && !requiresDurableToolResult) {
          return false;
        }
        const fastModeAutoProgress =
          isFastModeAutoProgressPayload(payload) && !requiresDurableToolResult;
        const verboseToolResult = !requiresDurableToolResult && shouldEmitVerboseToolResult();
        const transientToolResultProgress = requiresDurableToolResult
          ? undefined
          : channelToolResultProgress;
        let callback = verboseToolResult ? undefined : transientToolResultProgress;
        if (fastModeAutoProgress) {
          const lifecycleToolResult = sourceOpts?.allowToolLifecycleWhenProgressHidden === true;
          const sourceDeliverySuppressed =
            turn.queued.run.sourceReplyDeliveryMode === "message_tool_only";
          const callbackAllowedBySource =
            !sourceDeliverySuppressed ||
            sourceOpts?.allowProgressCallbacksWhenSourceDeliverySuppressed === true;
          const callbackAllowed =
            callbackAllowedBySource &&
            (forceToolResultProgress || verboseToolResult || lifecycleToolResult);
          callback = callbackAllowed ? sourceOpts?.onToolResult : undefined;
        } else if (
          !transientToolResultProgress &&
          !verboseToolResult &&
          !requiresDurableToolResult
        ) {
          return false;
        }
        if (callback) {
          const visible = (await settleProgressVisibilityCallbackResult(callback(payload))).visible;
          if (visible || !fastModeAutoProgress) {
            return visible;
          }
        }
        if (fastModeAutoProgress && !forceToolResultProgress && !verboseToolResult) {
          return false;
        }
        await params.onToolResult(payload);
        return true;
      });
    },
  };
  const pendingToolTasks = new (class extends Set<Promise<void>> {
    override add(task: Promise<void>): this {
      trackPendingWork(task, "tool");
      return super.add(task);
    }
  })();
  let pendingWorkDrain: Promise<void> | undefined;
  const drainPendingWork = () => {
    pendingWorkDrain ??= (async () => {
      await drainPendingToolTasks({ tasks: pendingWorkTasks });
      pendingToolTasks.clear();
    })();
    return pendingWorkDrain;
  };
  const sessionCtx = buildFollowupTemplateContext(turn);
  const channelAdmissionFailure =
    turn.preflightError !== undefined && isChannelRunAuthorizationError(turn.preflightError);
  if (turn.preflightError && !turn.preflightFailurePayload && !channelAdmissionFailure) {
    throw turn.preflightError instanceof Error
      ? turn.preflightError
      : new Error(formatErrorMessage(turn.preflightError));
  }
  const recorder = turn.queued.userTurnTranscriptRecorder;
  const sourceMessage = await recorder?.resolveMessage();
  turn.operation.abortSignal.throwIfAborted();
  const sourceTurnId = resolveReplySourceTurnId({
    sourceTurnId: sourceMessage?.idempotencyKey ?? turn.queued.sourceTurnId,
    admissionRunId:
      turn.queued.run.inputProvenance?.kind === "internal_system"
        ? undefined
        : turn.queued.messageId,
    ingressProvider: turn.queued.run.messageProvider,
  });
  const inputAdmission = createReplyInputAdmission({
    followupRun: turn.queued,
    replyOperation: turn.operation,
    runId: turn.runId,
    sourceTurnId,
    sessionKey: turn.session.kind === "session" ? turn.session.key : undefined,
    setEntry: (entry) => turn.session.publish(entry),
    storePath: turn.session.kind === "session" ? turn.session.storePath : undefined,
  });
  const goalUsage: RunEntryGoalUsage = {};
  let accepted = false;
  let execution: AgentTurnExecutionResult;
  const runStartedAt = Date.now();
  try {
    turn.queued.run.internalEventExecution?.assertCurrent?.();
    await inputAdmission.admitUserTurn(recorder);
    accepted = true;
    await admitFollowupRunLifecycle(turn.queued);
    turn.operation.abortSignal.throwIfAborted();
    setChannelSourceTurnId(sessionCtx, sourceTurnId);
    if (turn.preflightFailurePayload && !channelAdmissionFailure) {
      turn.operation.fail("run_failed", turn.preflightError);
      execution = {
        runId: turn.runId,
        outcome: { kind: "rejected", payload: turn.preflightFailurePayload },
      };
    } else {
      if (
        turn.session.kind === "session" &&
        !turn.preflightError &&
        !turn.queued.run.internalEventExecution
      ) {
        const eventsBlock = await drainFormattedSystemEvents({
          cfg: turn.config,
          agentId: turn.queued.run.agentId,
          sessionKey: turn.session.key,
          isMainSession: false,
          isNewSession: false,
        });
        if (eventsBlock) {
          turn.queued.currentInboundContext = appendCurrentInboundContext(
            turn.queued.currentInboundContext,
            [{ kind: "conversation-data", text: eventsBlock }],
          );
        }
      }
      Object.assign(
        turn.queued.run,
        resolveTurnPersonalProfiles(
          turn.queued.run.sessionKey,
          turn.session.current(),
          turn.queued.personalBootstrapEligible === true,
        ),
      );
      await turn.operation.bindToolAuthoritySnapshotAsync(
        prepareReplyRunToolAuthority(
          turn.queued,
          turn.session.current(),
          captureReplyOperationSessionReader(turn.operation),
        ),
      );
      turn.operation.setPhase("running");
      const gatewayOwnsCompletion =
        turn.queued.queuedFollowupReplyDisposition?.kind === "deliver" &&
        turn.queued.queuedFollowupReplyDisposition.deliver.ownsCompletion?.(
          turn.queued.originatingChannel,
        ) === true;
      if (gatewayOwnsCompletion) {
        turn.queued.run.mediaNormalizationOwner = "gateway";
      }
      turn.queued.currentInboundContext = consumePendingGroupHistory(turn.queued);
      const execute = () =>
        executeAgentTurn({
          goalUsage,
          implicitChildSettlement: "turn-end",
          completionSource: gatewayOwnsCompletion ? "reply-dispatch" : undefined,
          commandBody: turn.queued.prompt,
          transcriptCommandBody: turn.queued.transcriptPrompt,
          followupRun: turn.queued,
          sessionCtx,
          replyOperation: turn.operation,
          opts: progressOpts,
          resolveVisibleReplyDelivery: async () => {
            await drainPendingWork();
            return visibleReplyDelivered;
          },
          typingSignals,
          blockReplyPipeline: null,
          blockStreamingEnabled: false,
          resolvedBlockStreamingBreak: turn.queued.run.blockReplyBreak,
          applyReplyToMode: (payload) => payload,
          shouldEmitToolResult,
          shouldEmitToolOutput,
          pendingToolTasks,
          sessionKey: turn.session.kind === "session" ? turn.session.key : undefined,
          runtimePolicySessionKey: turn.queued.run.runtimePolicySessionKey,
          getActiveSessionEntry: turn.session.current,
          activeSessionStore: turn.sessionStore,
          storePath: turn.session.kind === "session" ? turn.session.storePath : undefined,
          resolvedVerboseLevel: currentVerboseLevel(),
          toolProgressDetail: defaults.toolProgressDetail,
          onCompactionNoticePayload: async (payload) => {
            await enqueueProgressResult(async () => {
              if (!progressAllowed()) {
                return false;
              }
              await params.onCompactionNoticePayload(payload);
              return true;
            });
          },
        });
      turn.operation.abortSignal.throwIfAborted();
      const run = turn.queued.run;
      const channelOwner =
        run.senderIsOwner &&
        isFreshChannelCronAuthorityTurn({
          messageProvider: run.messageProvider,
          senderId: run.senderId,
          isRoomEvent: roomEvent,
          inputProvenance: run.inputProvenance,
          spawnedBy: run.spawnedBy,
          suppressNextUserMessagePersistence: run.suppressNextUserMessagePersistence,
        })
          ? turn.queued.createChannelCronAuthority?.(
              turn.runId,
              getCommandOwnerAuthority(run)?.isCurrent,
            )
          : undefined;
      const capability =
        channelOwner ??
        (!roomEvent &&
        !run.scheduledAutomation &&
        !run.inputProvenance &&
        !run.suppressNextUserMessagePersistence
          ? turn.queued.readmitCronAuthority?.(
              turn.runId,
              turn.queued.operatorAuthority,
              turn.session.current(),
            )
          : undefined);
      progressOpts.cronCreatorAuthorityCapability = capability;
      const runWithInput = async () => {
        const acquire = turn.operation.acquireSourceReplySendSlot;
        if (!commentary || !acquire || acquire !== grouped?.acquireSourceReplySendSlot) {
          return withCurrentUserTurnInput(recorder, execute);
        }
        const orderedAcquire = async (signal?: AbortSignal) => {
          await runWithDispatchAbortSignal(signal, () =>
            enqueueProgress(commentary.flushPendingCommentaryProgress),
          );
          return acquire(signal);
        };
        turn.operation.acquireSourceReplySendSlot = orderedAcquire;
        try {
          return await withCurrentUserTurnInput(recorder, execute);
        } finally {
          if (turn.operation.acquireSourceReplySendSlot === orderedAcquire) {
            turn.operation.acquireSourceReplySendSlot = acquire;
          }
        }
      };
      execution = capability
        ? await runWithCronCreatorAuthorityCapability(
            capability,
            runWithInput,
            turn.operation.abortSignal,
          )
        : await runWithInput();
    }
  } catch (error) {
    await drainPendingWork();
    const ingressTimedOut =
      isIngressAdoptionLostError(error) &&
      error.code === "guillotined" &&
      !isAgentRunDirectAbortReason(turn.operation.abortSignal.reason);
    if (!accepted || (turn.operation.abortSignal.aborted && !ingressTimedOut)) {
      throw error;
    }
    const { text, ...notice } = resolveAgentRunFailure({
      inputProvenance: turn.queued.run.inputProvenance,
      replyExpectation: resolveFollowupReplyExpectation(turn),
      isGenericRunnerFailure: true,
      visibleReplyDelivered,
    });
    if (
      turn.queued.controllerInput?.retirementRequested === true &&
      (turn.queued.controllerClaim?.custody ?? turn.queued.controllerInput.custody).failure ===
        error
    ) {
      createAgentLifecycleTerminalBackstop({
        runId: turn.runId,
        sessionKey: turn.session.kind === "session" ? turn.session.key : undefined,
        startedAt: runStartedAt,
        getLifecycleGeneration: () =>
          turn.operation.lifecycleGeneration ?? getAgentEventLifecycleGeneration(),
        resolveTerminationFields: (failure) =>
          resolveReplyOperationTerminationFields(
            failure,
            turn.operation.abortSignal,
            turn.operation,
          ),
      }).emit("error", error, notice);
    }
    turn.operation.fail("run_failed", error);
    execution = {
      runId: turn.runId,
      outcome: {
        kind: "rejected",
        ...goalUsage,
        payload: markAgentRunFailureReplyPayload({ text }, true),
      },
    };
  }
  recordReplyOperationAgentTurn(
    turn.queued.replyOperationRunStates,
    turn.operation,
    execution.outcome,
  );
  return {
    commentaryPayloadsEnabled,
    execution,
    runStartedAt,
    sessionCtx,
    pendingToolTasks,
    progress: {
      drain: async () => {
        await drainPendingWork();
        await commentary?.flushPendingCommentaryProgress();
        const firstFailure: unknown = pendingTaskFailures.progress ?? pendingTaskFailures.tool;
        if (firstFailure !== undefined) {
          throw firstFailure instanceof Error
            ? firstFailure
            : new Error(formatErrorMessage(firstFailure));
        }
      },
    },
  };
}
