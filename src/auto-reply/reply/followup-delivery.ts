import { hasOutboundReplyContent } from "openclaw/plugin-sdk/reply-payload";
import { hasCompletionMessageSessionSpawn } from "../../agents/accepted-session-spawn.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import {
  hasCommittedSourceReplyDeliveryEvidence,
  hasCompletedSourceReplyDeliveryEvidence,
  hasVisibleCommittedMessagingToolDeliveryEvidence,
  resolveSourceReplyDelivery,
} from "../../agents/embedded-agent-runner/delivery-evidence.js";
import {
  createMissingReplyNotice,
  MISSING_REPLY_NOTICE_TEXT,
  isRequiredReplyExpectation,
  isSyntheticSourceReplyTurn,
  resolveReplyCompletion,
  shouldDeliverMissingReplyNotice,
} from "../../agents/reply-completion.js";
import { buildAgentRuntimeDeliveryPlan } from "../../agents/runtime-plan/build.js";
import { logVerbose } from "../../globals.js";
import { defaultRuntime } from "../../runtime.js";
import { chatRef, type ChatRef } from "../../sessions/chat-ref.js";
import { hasUnansweredSteeredUserInput } from "../../sessions/reply-operation-steered-input.js";
import { sessionDeliveryChannel } from "../../utils/delivery-context.read.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import {
  getReplyPayloadMetadata,
  isHostNoticePayload,
  isReplyPayloadTerminalContent,
  markReplyPayloadForSourceSuppressionDelivery,
  selectAutomationReplyPayloads,
} from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import {
  normalizeAssistantFinalDeliveryText,
  resolveTerminalReplyDelivery,
} from "./agent-runner-core.js";
import type { AgentTurnExecutionResult } from "./agent-runner-execution.types.js";
import {
  markPostCompactionModelFailurePayload,
  renderPostCompactionModelFailurePayload,
  shouldAppendRefusalToMediaOnlyReply,
} from "./agent-runner-failure-reply.js";
import type { AccountedAgentTurn } from "./agent-runner-result-accounting.js";
import { appendUsageLine, resolveResponseUsageLine } from "./agent-runner-usage-line.js";
import {
  canCompleteMessagingToolDuplicate,
  resolveAutomationReplyState,
  retainAutomationReasoningWithFinal,
} from "./automation-reply-payloads.js";
import { deliverBlockReply } from "./block-reply-delivery.js";
import { requiresDurableToolResultDelivery } from "./dispatch-from-config.payloads.js";
import {
  createFollowupPayloadPreparer,
  resolveFollowupPayloadContext,
  resolveFollowupDeliveryPayloads,
  resolveFollowupImplicitReply,
} from "./followup-delivery-payloads.js";
import { createFollowupSpeechPreparer } from "./followup-delivery-tts.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import { resolveFollowupReplyOrigin, resolveOriginMessageProvider } from "./origin-routing.js";
import { warnPrivateMessageToolFinal } from "./private-message-tool-final.js";
import { canOfferLogs, prepareProviderFailurePayload } from "./provider-failure-payload.js";
import { enqueueFollowupRun, resolveQueueSettings, type FollowupRun } from "./queue.js";
import { resolveFollowupSourceMessageId } from "./queue/delivery-context.js";
import type { ReplyDispatchKind } from "./reply-dispatcher.types.js";
import { omitRewrittenSentMedia } from "./reply-payloads-dedupe.js";
import type { AdmittedFollowupTurn, FollowupRunnerParams } from "./reply-turn-admission.types.js";
import { isRoutableChannel, routeReply } from "./route-reply.js";
import {
  resolveFollowupReplyExpectation,
  resolveSourceReplyVisibilityPolicy,
} from "./source-reply-delivery-mode.js";
import {
  isReplyOperationStalledBeforeOutput,
  resolveStalledTurnNoticeText,
} from "./stalled-turn-recovery.js";
import { resolveStrandedReplyRecovery } from "./stranded-reply-recovery.js";
import { createTypingSignaler } from "./typing-mode.js";
import {
  attachWaitingStatusProgressContinuation,
  buildWaitingStatusPayload,
} from "./waiting-status.js";

export async function resolveFollowupDeliveryDecision(params: {
  turn: AdmittedFollowupTurn;
  execution: AgentTurnExecutionResult;
  accounting?: Pick<
    AccountedAgentTurn,
    | "providerUsed"
    | "modelUsed"
    | "terminalFailurePayload"
    | "payloadArray"
    | "usage"
    | "preserveUserFacingSessionState"
    | "replyUsageState"
    | "preparePricing"
  > & {
    compactionNotice?: ReplyPayload;
    diagnosticsPayload?: ReplyPayload;
  };
  opts?: InternalGetReplyOptions;
}) {
  const { turn, execution, accounting, opts } = params;
  if (turn.sendPolicy === "deny") {
    return { kind: "suppress" as const, reason: "send-policy" as const };
  }
  if (
    turn.queued.currentInboundEventKind === "room_event" &&
    !isInternalMessageChannel(turn.queued.originatingChannel)
  ) {
    return { kind: "suppress" as const, reason: "room-event" as const };
  }
  const sourcePolicy = resolveSourceReplyVisibilityPolicy({
    cfg: turn.config,
    scheduledAutomation: turn.queued.run.scheduledAutomation !== undefined,
    ctx: {
      ChatType: turn.queued.originatingChatType ?? turn.queued.run.chatType,
      InboundEventKind: turn.queued.currentInboundEventKind,
      Provider: turn.queued.originatingChannel ?? turn.queued.run.messageProvider,
      Surface: turn.queued.originatingChannel ?? turn.queued.run.messageProvider,
    },
    requested: turn.queued.run.sourceReplyDeliveryMode ?? opts?.sourceReplyDeliveryMode,
    sendPolicy: turn.sendPolicy,
  });
  const terminalReplyExpectation = resolveFollowupReplyExpectation(turn);
  const isInteractive =
    isRequiredReplyExpectation(terminalReplyExpectation) ||
    (!isSyntheticSourceReplyTurn({
      inputProvenance: turn.queued.run.inputProvenance,
      scheduledAutomation: turn.queued.run.scheduledAutomation !== undefined,
    }) &&
      !isInternalMessageChannel(
        turn.queued.originatingChannel ?? turn.queued.run.messageProvider,
      ) &&
      Boolean(
        turn.queued.originatingTo?.trim() ||
        opts?.onBlockReply ||
        turn.queued.queuedFollowupReplyDisposition?.kind === "deliver",
      ));
  const deliveryContext = resolveFollowupPayloadContext(turn);
  const preparePayloads = createFollowupPayloadPreparer({
    ...deliveryContext,
    hasRepliedRef: opts?.hasRepliedRef,
  });
  if (execution.outcome.kind === "aborted") {
    if (
      turn.queued.stalledTurnRecovery === true &&
      isReplyOperationStalledBeforeOutput(turn.operation)
    ) {
      const payloads = preparePayloads([
        markReplyPayloadForSourceSuppressionDelivery({
          text: resolveStalledTurnNoticeText(turn.operation),
          isError: true,
        }),
      ]);
      if (payloads.length > 0) {
        return { kind: "deliver" as const, payloads };
      }
    }
    return { kind: "suppress" as const, reason: "aborted" as const };
  }
  const postCompactionModelFailure = execution.outcome.postCompactionModelFailure;
  const renderFailurePayloads = (payloads: ReplyPayload[]) =>
    payloads.map((payload) => {
      const marked = markPostCompactionModelFailurePayload(postCompactionModelFailure, payload);
      // A typed failure's text will be rendered when the follow-up chooses its sink.
      return marked.failure ? marked : renderPostCompactionModelFailurePayload(marked);
    });
  if (execution.outcome.kind === "rejected") {
    if (!isInteractive) {
      return { kind: "suppress" as const, reason: "silent" as const };
    }
    if (
      sourcePolicy.sourceReplyDeliveryMode === "message_tool_only" &&
      getReplyPayloadMetadata(execution.outcome.payload)?.deliverDespiteSourceReplySuppression !==
        true
    ) {
      return { kind: "suppress" as const, reason: "message-tool-only" as const };
    }
    const payloads = renderFailurePayloads(
      preparePayloads([execution.outcome.payload], {
        reasoningPayloadsEnabled: opts?.reasoningPayloadsEnabled === true,
        commentaryPayloadsEnabled: opts?.commentaryPayloadsEnabled === true,
      }),
    );
    return payloads.length > 0
      ? {
          kind: "deliver" as const,
          payloads,
          resolved: execution.outcome.resolved,
        }
      : { kind: "suppress" as const, reason: "silent" as const };
  }
  if (!accounting) {
    return { kind: "suppress" as const, reason: "silent" as const };
  }
  const runtimeResolved = {
    provider: accounting.providerUsed,
    model: accounting.modelUsed,
  };
  const result = execution.outcome.result;
  const terminalRunFailed = execution.outcome.status === "failed";
  const missingReplyNoticeAllowed = shouldDeliverMissingReplyNotice({
    ...turn.queued.run,
    replyOperation: turn.operation,
    scheduledAutomation: turn.queued.run.scheduledAutomation !== undefined,
    terminalReplyExpectation,
    trigger: turn.queued.run.internalEventExecution ? "event" : "user",
    currentInboundEventKind: turn.queued.currentInboundEventKind,
  });
  const {
    resolveCompletion,
    successfulTerminal,
    authoredSilence,
    pendingContinuation,
    automationNoChange,
    reasoningPayloadsEnabled,
  } = resolveAutomationReplyState(execution.outcome, {
    opts,
    terminalFailurePayload: accounting.terminalFailurePayload,
  });
  const directBlockDeliveries = execution.outcome.directBlockDeliveries;
  const sourceReplyDelivery = resolveSourceReplyDelivery(
    result,
    await resolveTerminalReplyDelivery({
      directBlockDeliveries,
      resolveReplyDelivery: opts?.resolveReplyDelivery,
      sourceReplyDeliveryState: result.sourceReplyDeliveryState,
    }),
  );
  let completion = resolveCompletion(terminalReplyExpectation, sourceReplyDelivery);
  const waitingStatusParams = {
    completion,
    continuationPending: result.meta?.continuationPending === true,
    mediaContinuation:
      result.meta?.continuationPending === true &&
      !hasCompletionMessageSessionSpawn(result.acceptedSessionSpawns),
    yielded: result.meta?.yielded === true,
    yieldAcknowledgment: result.meta?.yieldAcknowledgment,
    runId: execution.runId,
    hasVisibleMessageDelivery:
      hasCommittedSourceReplyDeliveryEvidence(result) ||
      hasVisibleCommittedMessagingToolDeliveryEvidence(result) ||
      result.didSendDeterministicApprovalPrompt === true,
    steeredInputUnanswered: hasUnansweredSteeredUserInput(turn.operation),
  };
  const waitingStatusPayload = terminalRunFailed
    ? undefined
    : buildWaitingStatusPayload(waitingStatusParams);
  const suppress = async (reason: "silent" | "message-tool-only") => {
    if (!terminalRunFailed && pendingContinuation && opts?.adoptContinuationProgressDraft) {
      await attachWaitingStatusProgressContinuation({
        adoptContinuationProgressDraft: opts.adoptContinuationProgressDraft,
        runId: execution.runId,
        acceptedSessionSpawns: result.acceptedSessionSpawns,
        operation: turn.operation,
      });
    }
    return { kind: "suppress" as const, reason };
  };
  if (waitingStatusPayload) {
    await attachWaitingStatusProgressContinuation({
      payload: waitingStatusPayload,
      runId: execution.runId,
      acceptedSessionSpawns: result.acceptedSessionSpawns,
      operation: turn.operation,
    });
  }
  const quietFinal =
    (completion.outcome === "silent" || automationNoChange) && completion.outcome !== "missing";
  const sourcePayloads = selectAutomationReplyPayloads(
    accounting.payloadArray,
    automationNoChange,
    authoredSilence,
  );
  if (quietFinal && sourcePayloads.length === 0) {
    return suppress("silent");
  }
  const completedSourceDelivery = hasCompletedSourceReplyDeliveryEvidence(result);
  const assistantFinalText = normalizeAssistantFinalDeliveryText(
    result.meta?.finalAssistantVisibleText ?? "",
  );
  const unchangedSent = await omitRewrittenSentMedia(result, sourcePayloads);
  let payloads = preparePayloads(sourcePayloads, {
    reasoningPayloadsEnabled,
    commentaryPayloadsEnabled: opts?.commentaryPayloadsEnabled === true,
    sentMediaUrls: unchangedSent.sentMediaUrls,
    sentTargets: unchangedSent.messagingToolSentTargets,
    sentTexts: result.messagingToolSentTexts,
    onDeliveredTerminalDuplicate: () => {
      if (
        canCompleteMessagingToolDuplicate({
          result,
          completion,
          successfulTerminal,
          pendingContinuation,
          sourceReplyDeliveryMode: sourcePolicy.sourceReplyDeliveryMode,
          steeredInputUnanswered: hasUnansweredSteeredUserInput(turn.operation),
        })
      ) {
        completion = resolveReplyCompletion(terminalReplyExpectation, "delivered");
      }
    },
  });
  if (successfulTerminal && !completedSourceDelivery && completion.outcome === "delivered") {
    await opts?.onObservedReplyDelivery?.();
  }
  const recovery =
    terminalRunFailed || !missingReplyNoticeAllowed || completion.outcome !== "missing"
      ? ({ kind: "none" } as const)
      : resolveStrandedReplyRecovery({
          base: turn.queued,
          replyOperation: turn.operation,
          payloads,
          finalText: assistantFinalText,
          terminalReply: result.meta?.terminalReply,
          sourceReplyDeliveryMode: sourcePolicy.sourceReplyDeliveryMode,
          sendPolicyDenied: sourcePolicy.sendPolicyDenied,
          successfulSourceReplyDelivery: completedSourceDelivery,
          isRoomEvent: false,
        });
  if (recovery.kind === "retry") {
    return {
      kind: "retry-source-delivery" as const,
      run: recovery.run,
      finalTextLength: assistantFinalText.trim().length,
      resolved: runtimeResolved,
    };
  }
  if (recovery.kind === "diagnostic") {
    const [payload] = resolveFollowupDeliveryPayloads({
      ...deliveryContext,
      payloads: [recovery.payload],
    });
    return payload
      ? { kind: "deliver" as const, payloads: [payload], resolved: runtimeResolved }
      : { kind: "suppress" as const, reason: "silent" as const };
  }
  const terminalPayloads = payloads.filter(
    (payload) =>
      isReplyPayloadTerminalContent(payload) &&
      ((!terminalRunFailed && !pendingContinuation) ||
        sourcePolicy.sourceReplyDeliveryMode !== "message_tool_only" ||
        getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression === true),
  );
  const hasTerminalPayload = terminalPayloads.length > 0;
  if (!hasTerminalPayload && completion.outcome === "missing" && !turn.operation.result) {
    turn.operation.fail("run_failed", new Error(MISSING_REPLY_NOTICE_TEXT));
    opts?.onAgentRunTerminalOutcome?.("failed");
  }
  const fallbackPayload = terminalRunFailed
    ? accounting.terminalFailurePayload &&
      isInteractive &&
      completion.outcome !== "delivered" &&
      completion.outcome !== "pending" &&
      completion.outcome !== "blocked"
      ? sourcePolicy.sourceReplyDeliveryMode === "message_tool_only"
        ? markReplyPayloadForSourceSuppressionDelivery(accounting.terminalFailurePayload)
        : accounting.terminalFailurePayload
      : undefined
    : (waitingStatusPayload ??
      (missingReplyNoticeAllowed && completion.outcome === "missing"
        ? createMissingReplyNotice()
        : undefined));
  if (
    fallbackPayload &&
    (!hasTerminalPayload || shouldAppendRefusalToMediaOnlyReply(fallbackPayload, terminalPayloads))
  ) {
    payloads.push(...preparePayloads([fallbackPayload]));
  }
  if (accounting.compactionNotice) {
    payloads.unshift(...preparePayloads([accounting.compactionNotice]));
  }
  if (accounting.diagnosticsPayload && payloads.length > 0) {
    payloads.push(...preparePayloads([accounting.diagnosticsPayload]));
  }
  const completedSourceUsageFooter =
    sourcePolicy.sourceReplyDeliveryMode === "message_tool_only" && completedSourceDelivery;
  const skipEmptyPendingUsageFooter =
    payloads.length === 0 && completion.outcome === "pending" && !completedSourceUsageFooter;
  const responseUsageLine = skipEmptyPendingUsageFooter
    ? undefined
    : await resolveResponseUsageLine({
        preparePricing: accounting.preparePricing,
        config: turn.config,
        sessionRaw: turn.session.current()?.responseUsage,
        channel: resolveOriginMessageProvider({
          originatingChannel: turn.queued.originatingChannel,
          provider: turn.queued.run.messageProvider,
        }),
        usage: accounting.usage,
        provider: accounting.providerUsed,
        model: accounting.modelUsed,
        preserveUserFacingSessionState: accounting.preserveUserFacingSessionState,
        replyUsageState: accounting.replyUsageState,
      });
  let sourceUsageFooter: ReplyPayload | undefined;
  if (responseUsageLine) {
    if (completedSourceUsageFooter) {
      sourceUsageFooter = markReplyPayloadForSourceSuppressionDelivery({
        text: responseUsageLine,
        isStatusNotice: true,
      });
    } else {
      payloads = appendUsageLine(payloads, responseUsageLine);
    }
  }
  payloads = renderFailurePayloads(payloads);
  if (sourceUsageFooter) {
    payloads = [...payloads, sourceUsageFooter];
  }
  if (sourcePolicy.sourceReplyDeliveryMode === "message_tool_only") {
    payloads = payloads.filter(
      (payload) => getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression === true,
    );
    if (payloads.length === 0) {
      return suppress("message-tool-only");
    }
  }
  if (execution.outcome.automation) {
    payloads = retainAutomationReasoningWithFinal(payloads);
  }
  return payloads.length > 0
    ? { kind: "deliver" as const, payloads, resolved: runtimeResolved }
    : suppress("silent");
}

export async function deliverFollowupDecision(params: {
  decision: Awaited<ReturnType<typeof resolveFollowupDeliveryDecision>>;
  turn: AdmittedFollowupTurn;
  defaults: FollowupRunnerParams;
  runId: string;
  runFollowup: (run: FollowupRun) => Promise<void>;
  kind?: ReplyDispatchKind;
  onObservedReplyDelivery?: (terminal: boolean) => Promise<void> | void;
}) {
  const { decision, turn, defaults, onObservedReplyDelivery } = params;
  if (decision.kind === "suppress") {
    turn.queued.run.internalEventExecution?.onSuppressed?.(decision.reason);
    logVerbose(`followup queue: delivery suppressed (${decision.reason})`);
    return { kind: "completed" as const, payloads: [] };
  }
  if (turn.queued.run.sessionEventOrigin?.deliver === false) {
    logVerbose("followup queue: delivery suppressed by its silent source event");
    return { kind: "completed" as const, payloads: [] };
  }
  let payloads: ReplyPayload[];
  if (decision.kind === "retry-source-delivery") {
    warnPrivateMessageToolFinal({
      sessionKey: turn.session.kind === "session" ? turn.session.key : undefined,
      channel:
        turn.queued.originatingChannel ??
        turn.queued.run.messageProvider ??
        sessionDeliveryChannel(turn.session.current()),
      finalTextLength: decision.finalTextLength,
    });
    const key = turn.session.kind === "session" ? turn.session.key : turn.queued.run.sessionKey;
    const retrySourceDisposition = turn.queued.queuedFollowupReplyDisposition;
    const retryDelivery =
      retrySourceDisposition?.kind === "deliver"
        ? retrySourceDisposition.deliver.createSourceRetry?.()
        : undefined;
    const retryRun = {
      ...decision.run,
      controllerInput: undefined,
      controllerClaim: undefined,
      ...(retryDelivery
        ? { queuedFollowupReplyDisposition: { kind: "deliver" as const, deliver: retryDelivery } }
        : {}),
    };
    const enqueued =
      key &&
      enqueueFollowupRun(
        key,
        retryRun,
        resolveQueueSettings({
          cfg: turn.config,
          channel: turn.queued.originatingChannel ?? turn.queued.run.messageProvider,
          sessionEntry: turn.session.current(),
        }),
        "none",
        params.runFollowup,
        false,
        {
          position: "front",
          storePath: turn.session.kind === "session" ? turn.session.storePath : undefined,
        },
      );
    if (enqueued) {
      return { kind: "source-retry" as const };
    }
    payloads = [createMissingReplyNotice()];
  } else {
    payloads = decision.payloads;
  }
  if (params.kind === "block" || decision.kind === "retry-source-delivery") {
    payloads = resolveFollowupDeliveryPayloads({
      ...resolveFollowupPayloadContext(turn),
      payloads,
    });
  }
  const runId = params.runId;
  const kind = params.kind ?? "final";
  const observe = (payload: ReplyPayload) =>
    onObservedReplyDelivery?.(
      kind === "final" &&
        isReplyPayloadTerminalContent(payload) &&
        !isHostNoticePayload(payload) &&
        !getReplyPayloadMetadata(payload)?.continuationStatus,
    );
  const mirror =
    decision.kind === "deliver" && params.kind && params.kind !== "final" ? false : undefined;
  const resolved = decision.resolved;
  const { originatingChannel } = turn.queued;
  const originatingTo = turn.queued.originatingDeliveryTo ?? turn.queued.originatingTo;
  const originRoutable = Boolean(isRoutableChannel(originatingChannel) && originatingTo);
  const deliveryPlan = buildAgentRuntimeDeliveryPlan({
    provider: resolved?.provider ?? turn.queued.run.provider,
    modelId: resolved?.model ?? turn.queued.run.model,
    config: turn.config,
    workspaceDir: turn.queued.run.workspaceDir,
    agentDir: turn.queued.run.agentDir,
  });
  payloads = payloads.filter((payload) => hasOutboundReplyContent(payload));
  if (payloads.length === 0) {
    return { kind: "completed" as const, payloads: [] };
  }
  const sourceDisposition = turn.queued.queuedFollowupReplyDisposition;
  if (sourceDisposition?.kind === "drop") {
    logVerbose(`followup queue: source delivery dropped (${sourceDisposition.reason})`);
    return { kind: "completed" as const, payloads: [] };
  }
  const deliverQueuedBatch = sourceDisposition?.deliver;
  const { sameChannelOrigin, crossChannelOrigin, transportCurrentMessageId } =
    resolveFollowupReplyOrigin(turn.queued);
  const prepareFailureForChannel = (
    payload: ReplyPayload,
    channel: string | undefined,
    toOrigin = false,
  ) => {
    if (!payload.failure && !getReplyPayloadMetadata(payload)?.genericRunFailure) {
      return payload;
    }
    const prepared = prepareProviderFailurePayload(payload, {
      cfg: turn.config,
      channel,
      canViewLogs:
        toOrigin &&
        sameChannelOrigin &&
        kind === "final" &&
        originatingTo === turn.queued.originatingTo &&
        !turn.queued.run.scheduledAutomation &&
        (!turn.queued.run.inputProvenance ||
          turn.queued.run.inputProvenance.kind === "external_user") &&
        canOfferLogs(turn.queued.operatorAuthority, turn.queued.originatingChatType),
    });
    return payload.failure ? renderPostCompactionModelFailurePayload(prepared) : prepared;
  };
  const progressCompletion =
    kind === "tool"
      ? { kind: "progress" as const, toolResult: true as const }
      : { kind: "progress" as const };
  if (
    turn.queued.run.internalEventExecution ||
    deliverQueuedBatch?.ownsCompletion?.(originatingChannel)
  ) {
    if (!deliverQueuedBatch) {
      throw new Error("Internal event lost its originating delivery owner");
    }
    payloads = payloads.map((payload) => prepareFailureForChannel(payload, originatingChannel));
    if (kind !== "final") {
      await deliverQueuedBatch({
        kind: "queued-followup",
        runId,
        originatingChannel,
        payloads,
        completion: progressCompletion,
      });
    }
    return { kind: "completed" as const, payloads };
  }
  const fallbackDispatcher = sourceDisposition ? undefined : defaults.opts?.onBlockReply;
  const dispatcherAvailable = Boolean(deliverQueuedBatch || fallbackDispatcher);
  if (!originRoutable && !dispatcherAvailable) {
    defaultRuntime.error?.(
      "followup queue: completed with payloads but no origin route or visible dispatcher is available",
    );
    return { kind: "completed" as const, payloads: [] };
  }
  const typing = createTypingSignaler({
    typing: defaults.typing,
    mode: defaults.typingMode,
  });
  const crossChannelFailures: ReplyPayload[] = [];
  const queuedPayloads: ReplyPayload[] = [];
  let pending = false;
  const dispatchPayload = async (payload: ReplyPayload) => {
    if (deliverQueuedBatch) {
      queuedPayloads.push(payload);
    } else if (fallbackDispatcher) {
      const delivery = await deliverBlockReply(() => fallbackDispatcher(payload));
      pending ||= delivery.pending === true || delivery.outcome === "recovery-owned";
      if (
        delivery.outcome === "delivered" &&
        !delivery.pending &&
        (!originRoutable || sameChannelOrigin)
      ) {
        await observe(payload);
      }
    }
  };
  let deliveredCrossChannelOrigin = false;
  const prepareSpeech = createFollowupSpeechPreparer({ turn, defaults, kind });
  const sessionGeneration: ChatRef | undefined =
    turn.session.kind === "session" && turn.session.storePath && turn.session.current()
      ? chatRef({
          agentId: resolveSessionAgentId({
            sessionKey: turn.session.key,
            config: turn.config,
            fallbackAgentId: turn.queued.run.agentId,
          }),
          storePath: turn.session.storePath,
          sessionKey: turn.session.key,
        })
      : undefined;
  const currentMessageId = resolveFollowupSourceMessageId(turn.queued);
  const finalSourceId = kind === "final" ? currentMessageId : undefined;
  let originReply = resolveFollowupImplicitReply(turn.queued, finalSourceId);
  const adoptQueuedProgressDraft = defaults.opts?.adoptQueuedFollowupProgressDraft;
  for (let payload of payloads) {
    let releaseToolProgressSlot: ((finalDelivered: boolean) => void) | undefined;
    using _ = { [Symbol.dispose]: () => releaseToolProgressSlot?.(false) };
    const providerRoute = deliveryPlan.resolveFollowupRoute({
      payload,
      originatingChannel,
      originatingTo,
      originRoutable,
      dispatcherAvailable,
    });
    if (providerRoute?.route === "drop") {
      continue;
    }
    const route =
      providerRoute?.route === "origin" && originRoutable
        ? "origin"
        : providerRoute?.route === "dispatcher" && dispatcherAvailable
          ? "dispatcher"
          : originRoutable
            ? "origin"
            : "dispatcher";
    payload = prepareFailureForChannel(
      payload,
      route === "origin"
        ? originatingChannel
        : deliverQueuedBatch
          ? undefined
          : defaults.opts?.providerNoticeDeliveryChannel,
      route === "origin",
    );
    if (route === "origin") {
      const suppressions = (turn.queued.deliveryCorrelations ?? []).flatMap((correlation) =>
        correlation.shouldSuppressReply ? [correlation.shouldSuppressReply(payload)] : [],
      );
      if (suppressions.length > 0 && suppressions.every(Boolean)) {
        logVerbose("followup queue: origin reply suppressed by source policy");
        continue;
      }
      const toolProgress =
        kind === "tool" &&
        payload.channelData?.openclawToolProgressId &&
        payload.channelData?.openclawToolActivity &&
        !requiresDurableToolResultDelivery(payload)
          ? turn.queuedToolProgress
          : undefined;
      if (toolProgress) {
        releaseToolProgressSlot = await toolProgress.acquireSourceReplySendSlot(
          turn.operation.abortSignal,
        );
      }
      const grouped = await toolProgress?.render(payload);
      if (grouped === "suppressed" || (!grouped && toolProgress?.isFinalDelivered())) {
        continue;
      }
      const progressContinuation =
        kind === "final" ? getReplyPayloadMetadata(payload)?.progressContinuation : undefined;
      if (
        grouped === "delivered" ||
        (progressContinuation &&
          adoptQueuedProgressDraft &&
          (await adoptQueuedProgressDraft(payload, progressContinuation.adopt)))
      ) {
        for (const correlation of turn.queued.deliveryCorrelations ?? []) {
          correlation.onReplyDelivered?.(payload);
        }
        await observe(payload);
        continue;
      }
    }
    await typing.signalTextDelta(payload.text);
    if (
      turn.queued.stalledTurnRecovery !== true ||
      !isReplyOperationStalledBeforeOutput(turn.operation)
    ) {
      payload = await prepareSpeech(payload, route);
    }
    if (route !== "origin") {
      await dispatchPayload(payload);
    } else if (isRoutableChannel(originatingChannel) && originatingTo) {
      const metadata = getReplyPayloadMetadata(payload);
      const answerReply =
        isReplyPayloadTerminalContent(payload) && !isHostNoticePayload(payload)
          ? originReply
          : undefined;
      const result = await routeReply({
        payload:
          finalSourceId !== undefined
            ? (turn.queued.prepareQueuedOriginReply?.(payload) ?? payload)
            : payload,
        channel: originatingChannel,
        to: originatingTo,
        agentId: turn.queued.run.agentId,
        sessionKey: turn.queued.run.sessionKey,
        sessionGeneration,
        accountId: turn.queued.originatingAccountId,
        requesterSenderId: turn.queued.run.senderId,
        requesterSenderName: turn.queued.run.senderName,
        requesterSenderUsername: turn.queued.run.senderUsername,
        requesterSenderE164: turn.queued.run.senderE164,
        threadId: turn.queued.originatingThreadId,
        currentMessageId: transportCurrentMessageId,
        implicitReply: answerReply,
        cfg: turn.config,
        mirror:
          metadata?.assistantMessageIndex !== undefined ||
          metadata?.assistantTranscriptOwned === true
            ? false
            : mirror,
        replyKind: kind,
        runId,
      });
      const unsettled = result.queueCustody === "held" || result.ambiguous;
      if (answerReply?.mode === "first" && (result.delivered || unsettled)) {
        originReply = undefined;
      }
      if (!result.delivered && unsettled) {
        pending = true;
        logVerbose(
          `followup queue: route-reply remains pending: ${result.error ?? "unconfirmed delivery"}`,
        );
        continue;
      }
      if (!result.delivered && !result.suppressed) {
        const routeError = result.error ?? "no visible delivery";
        (dispatcherAvailable ? logVerbose : defaultRuntime.error)?.(
          `followup queue: route-reply failed: ${routeError}`,
        );
        if (sameChannelOrigin && dispatcherAvailable) {
          await dispatchPayload(payload);
        } else if (dispatcherAvailable) {
          crossChannelFailures.push(payload);
        }
      } else if (result.delivered) {
        for (const correlation of turn.queued.deliveryCorrelations ?? []) {
          correlation.onReplyDelivered?.(payload);
        }
        if (result.ok) {
          await observe(payload);
        } else {
          pending = true;
          await onObservedReplyDelivery?.(false);
          logVerbose(
            `followup queue: route-reply partially failed after delivery: ${
              result.error ?? "unknown error"
            }`,
          );
        }
        deliveredCrossChannelOrigin ||= crossChannelOrigin;
      }
    }
  }
  const terminalFailure = crossChannelFailures.some(isReplyPayloadTerminalContent);
  if (
    (terminalFailure || (crossChannelFailures.length > 0 && !deliveredCrossChannelOrigin)) &&
    dispatcherAvailable
  ) {
    await dispatchPayload({
      text:
        "Follow-up completed, but OpenClaw could not deliver it to the originating channel. " +
        "The reply content was not forwarded to this channel to avoid cross-channel misdelivery.",
      isError: true,
    });
  }
  if (kind !== "final" && queuedPayloads.length > 0) {
    await deliverQueuedBatch?.({
      kind: "queued-followup",
      runId,
      originatingChannel,
      payloads: queuedPayloads,
      completion: progressCompletion,
    });
  }
  return {
    kind: pending ? ("pending" as const) : ("completed" as const),
    payloads: queuedPayloads,
  };
}
