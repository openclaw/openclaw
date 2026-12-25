import {
  createMissingReplyNotice,
  resolveReplyCompletion,
  shouldDeliverMissingReplyNotice,
} from "../../agents/reply-completion.js";
import { recordAgentRunTerminalOutcome } from "../../channels/turn/agent-run-terminal-outcome.js";
import { logVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { settlePendingFinalDelivery } from "../../infra/outbound/delivery-completion.js";
import { cleanDeferredFinalText } from "../../tts/captioned-final.js";
import { extractTtsDirectiveFacts } from "../../tts/directive-facts.js";
import { resolveTtsSettingsSnapshotAsync } from "../../tts/tts-settings.js";
import { isExplicitFollowupCommandTurn } from "../command-turn-context.js";
import { registerReplyDispatcherSettledTask } from "../dispatch-dispatcher.js";
import {
  applyReplyPayloadTargetPolicy,
  getReplyPayloadMetadata,
  hasReplyPayloadSpeechContent,
  isReplyPayloadTerminalContent,
  markReplyPayloadAsTtsSupplement,
  retainSilentFinalPayloads,
  markReplyPayloadForSourceSuppressionDelivery,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";
import {
  isDispatchReplyOperationAbortedError,
  runWithDispatchAbortSignal,
} from "./dispatch-from-config.abort.js";
import type { executeDispatch } from "./dispatch-from-config.execute.js";
import {
  COLLABORATIVE_STEERING_DISABLED_TEXT,
  createFinalDispatchPayloadDedupeKey,
  QUEUE_CAP_REJECTION_TEXT,
  REPLY_RUN_QUEUED_BEHIND_STUCK_RUN_TEXT,
  shouldDeliverDespiteSourceReplySuppression,
} from "./dispatch-from-config.payloads.js";
import {
  clearPendingFinalDeliveryAfterSuccess,
  suppressPendingFinalDelivery,
} from "./dispatch-from-config.pending-final.js";
import type { ReplyDispatchDeliveryOutcome } from "./reply-dispatch-outcome.types.js";
import { isSingleUseReplyToMode } from "./reply-reference.js";
import { resolveReplyToMode } from "./reply-threading.js";

type ExecuteDispatchReadyState = Extract<
  Awaited<ReturnType<typeof executeDispatch>>,
  { status: "ready" }
>["state"];

export const needsTtsFallback = (clean: boolean, visible: string, fallback?: string) =>
  clean && !visible.trim() && Boolean(fallback?.trim());

export async function finalizeDispatchAndAudit(state: ExecuteDispatchReadyState) {
  const {
    cfg,
    ctx,
    deferFinalTtsText,
    deliveryChannel,
    rawLlmResponse,
    dispatcher,
    getDispatchAbortSignal,
    getObservedReplyDelivery,
    isRoutedReplyDelivered,
    markInboundDedupeReplayUnsafe,
    pendingContinuation,
    pendingContinuationSettlement,
    replyResult,
    replyRoute,
    routeReplyToOriginating,
    sendPolicyDenied,
    sessionAgentId,
    sessionKey,
    suppressDelivery,
    throwIfDispatchOperationAborted,
    turnLedger,
    waitForPendingDirectBlockReplyDelivery,
  } = state;
  const explicitSilence = state.replyOperationRunState.replyCompletion?.outcome === "silent";
  const finalReplies = Array.isArray(replyResult) ? replyResult : replyResult ? [replyResult] : [];
  const replies = explicitSilence ? retainSilentFinalPayloads(finalReplies) : finalReplies;
  const scheduledPayload = state.params.replyOptions?.scheduledAutomation?.job.payload;
  const finalReasoningEnabled = scheduledPayload
    ? scheduledPayload.kind === "agentTurn" && scheduledPayload.includeReasoning === true
    : state.reasoningPayloadsEnabled;
  const queueAdmission = state.replyOperationRunState.admission;
  const collaborativeSteeringRefused =
    queueAdmission?.status === "skipped" &&
    queueAdmission.reason === "collaborative-steering-disabled";
  const queuedFollowup =
    queueAdmission?.status === "accepted" && queueAdmission.mode === "followup";
  const stuckFollowup = queuedFollowup && state.replyOperationRunState.queuedBehindStuckRun;
  let queueNotice: ReplyPayload | undefined;
  if (collaborativeSteeringRefused || queuedFollowup) {
    queueNotice = markReplyPayloadForSourceSuppressionDelivery({
      text: collaborativeSteeringRefused
        ? COLLABORATIVE_STEERING_DISABLED_TEXT
        : stuckFollowup
          ? REPLY_RUN_QUEUED_BEHIND_STUCK_RUN_TEXT
          : "Your message is queued for a new turn after the current turn finishes. It hasn’t changed the work already in progress.",
      isStatusNotice: true,
    });
    setReplyPayloadMetadata(queueNotice, {
      queueAdmissionNotice: stuckFollowup ? "stuck" : queuedFollowup ? "queued" : true,
    });
    replies.push(queueNotice);
  }
  const durableDropOutcome = Boolean(state.params.replyOptions?.turnAdoptionLifecycle?.onDropped);
  const explicitFollowup = isExplicitFollowupCommandTurn(ctx);
  const dropHandledByOwner = durableDropOutcome && !explicitFollowup;
  const isPolicyDrop = () => {
    const disposition = state.replyOperationRunState.followupQueueDisposition;
    return disposition === "queue-cap-old" || disposition === "queue-cap-new";
  };
  const pendingFinalDeliveryIdentity = replies
    .map((reply) => getReplyPayloadMetadata(reply)?.pendingFinalDeliveryCompletion)
    .find((completion) => completion !== undefined);
  const beforeAgentRunBlocked =
    state.replyOperationRunState.replyCompletion?.outcome === "blocked" ||
    replies.some((reply) => getReplyPayloadMetadata(reply)?.beforeAgentRunBlocked === true);

  let queuedFinal = false;
  let routedFinalCount = 0;
  let sessionWriterDeliveryRevoked = false;
  let channelTransformSuppressedFinal = false;
  const finalDeliveries: Array<Awaited<ReturnType<typeof state.sendFinalPayload>>> = [];
  const sentFinalPayloadDedupeKeys = new Set<string>();
  const sentMessageIndexes = new Set<number | undefined>();
  const earlierBlockSpeech: Array<{
    speech: ReplyPayload;
    source: ReplyPayload;
    assistantMessageIndex: number;
    spoken?: boolean;
    outcome?: ReplyDispatchDeliveryOutcome | Promise<ReplyDispatchDeliveryOutcome>;
  }> = [];
  const readBlockSpeech = (include: (assistantMessageIndex: number | undefined) => boolean) =>
    state.progressState.blockTtsRanges
      .filter((range) => !range.spoken && include(range.assistantMessageIndex))
      .map(({ start, end }) => state.progressState.accumulatedBlockTtsText.slice(start, end))
      .join("");
  const resolveBlockSpeech = (index: number): ReplyPayload | undefined => {
    const text = readBlockSpeech((candidate) => candidate === index);
    const tts = state.progressState.blockTtsRanges
      .filter((range) => !range.spoken && range.assistantMessageIndex === index)
      .map((range) => getReplyPayloadMetadata(range.payload)?.tts)
      .find((facts) => facts?.text?.trim());
    if (tts) {
      return setReplyPayloadMetadata({ text: text.trim() ? text : undefined }, { tts });
    }
    return text.trim() ? { text } : undefined;
  };
  let deferredTtsTextPending = explicitSilence
    ? ""
    : state.progressState.blockTtsRanges.some((range) => range.spoken)
      ? readBlockSpeech(() => true)
      : state.progressState.accumulatedBlockTtsText;
  let continuationSettlementAttempted = false;
  let continuationSettlementRegistered = false;
  const settleContinuation = async (statusDelivered: boolean) => {
    if (!pendingContinuationSettlement || continuationSettlementAttempted) {
      return;
    }
    continuationSettlementAttempted = true;
    try {
      await pendingContinuationSettlement.settle(statusDelivered);
    } catch (error) {
      if (!statusDelivered) {
        throw error;
      }
      logVerbose(
        `dispatch-from-config: continuation batch handoff failed: ${formatErrorMessage(error)}`,
      );
      await pendingContinuationSettlement.settle(false);
    }
  };
  try {
    throwIfDispatchOperationAborted();
    if (state.preserveProgressCallbackStartOrder) {
      await state.progressState.progressCallbackStartTail;
    }
    if (!explicitSilence) {
      await state.flushPendingCommentaryProgress();
    }
    for (const [replyIndex, reply] of replies.entries()) {
      throwIfDispatchOperationAborted();
      if (queuedFollowup && reply === queueNotice) {
        if (isPolicyDrop()) {
          if (dropHandledByOwner) {
            continue;
          }
          reply.text =
            "Your queued message was dropped because the session queue is full. It hasn’t changed the work already in progress." +
            (explicitFollowup ? "" : " Please send it again after the current response finishes.");
          setReplyPayloadMetadata(reply, { queueAdmissionNotice: true });
        } else if (!stuckFollowup && queueAdmission.reason !== "explicit-followup") {
          continue;
        }
      }
      const suppressed =
        (reply.isReasoning === true && !finalReasoningEnabled) ||
        (reply.isCommentary === true && !state.commentaryPayloadsEnabled) ||
        (suppressDelivery && !shouldDeliverDespiteSourceReplySuppression(reply, state));
      const finalPayloadDedupeKey = suppressed
        ? undefined
        : createFinalDispatchPayloadDedupeKey(reply);
      if (
        finalPayloadDedupeKey === undefined ||
        sentFinalPayloadDedupeKeys.has(finalPayloadDedupeKey)
      ) {
        await suppressPendingFinalDelivery(reply);
        continue;
      }
      sentFinalPayloadDedupeKeys.add(finalPayloadDedupeKey);
      if (getReplyPayloadMetadata(reply)?.pendingFinalDeliveryCompletion) {
        setReplyPayloadMetadata(reply, { pendingFinalDeliveryCleanup: {} });
      }
      const terminal = isReplyPayloadTerminalContent(reply);
      const shouldAttachDeferredText = deferFinalTtsText && terminal;
      const finalReply = await state.sendFinalPayload(reply, {
        deliveryId: String(replyIndex),
        ...(shouldAttachDeferredText ? { deferredTtsText: deferredTtsTextPending } : {}),
      });
      const metadata = getReplyPayloadMetadata(reply);
      const hasSpeech = Boolean(metadata?.tts ?? extractTtsDirectiveFacts(reply.text ?? "").facts);
      if (terminal && !metadata?.precedingInputAnswer && hasSpeech) {
        deferredTtsTextPending = "";
      }
      state.observeDeliveryProgress(finalReply.dispatcherOutcome, "reply:final_delivered");
      const sentIndex = metadata?.precedingInputAnswer ? metadata.assistantMessageIndex : undefined;
      if (
        sentIndex !== undefined &&
        hasSpeech &&
        !shouldAttachDeferredText &&
        (finalReply.queuedFinal || finalReply.routedOutcome) &&
        !sentMessageIndexes.has(sentIndex) &&
        !explicitSilence
      ) {
        const speech = resolveBlockSpeech(sentIndex);
        if (speech) {
          earlierBlockSpeech.push({
            speech,
            source: reply,
            assistantMessageIndex: sentIndex,
            spoken: finalReply.spoken,
            outcome: finalReply.dispatcherOutcome ?? finalReply.routedOutcome,
          });
        }
        sentMessageIndexes.add(sentIndex);
        deferredTtsTextPending &&= readBlockSpeech((index) => !sentMessageIndexes.has(index));
      }
      if (finalReply.suppressionReason) {
        channelTransformSuppressedFinal ||= finalReply.suppressionReason === "channel_transform";
        if (!finalReply.blockDeliveryOutcome) {
          continue;
        }
      }
      finalDeliveries.push(finalReply);
      if (shouldAttachDeferredText) {
        deferredTtsTextPending = "";
      }
      queuedFinal ||= finalReply.queuedFinal;
      routedFinalCount += finalReply.routedFinalCount;
      if (finalReply.blockDeliveryOutcome) {
        const completion = metadata?.pendingFinalDeliveryCompletion;
        if (
          completion &&
          finalReply.blockDeliveryOutcome === "failed-deliver" &&
          !finalReply.pendingBlock
        ) {
          await settlePendingFinalDelivery({ kind: "pending-final", ...completion }, "unknown", [
            "prepared",
          ]);
        } else {
          await suppressPendingFinalDelivery(reply);
        }
        continue;
      }
      if (finalReply.pendingBlock) {
        continue;
      }
      const onFinalDeliverySuccess = metadata?.onFinalDeliverySuccess;
      if (onFinalDeliverySuccess) {
        if (finalReply.dispatcherOutcome) {
          registerReplyDispatcherSettledTask(dispatcher, async () => {
            if ((await finalReply.dispatcherOutcome) === "delivered") {
              onFinalDeliverySuccess();
            }
          });
        } else if (finalReply.routedFinalCount > 0) {
          onFinalDeliverySuccess();
        }
      }
      if (pendingContinuationSettlement && metadata?.continuationStatus) {
        if (finalReply.dispatcherOutcome) {
          registerReplyDispatcherSettledTask(dispatcher, async () => {
            const outcome = await finalReply.dispatcherOutcome;
            await settleContinuation(outcome === "delivered");
          });
          continuationSettlementRegistered = true;
        } else {
          await settleContinuation(finalReply.routedFinalCount > 0);
        }
      }
    }
    if (
      (explicitSilence ||
        (state.replyOperationRunState.replyCompletion?.outcome === "pending" &&
          replies.length === 0)) &&
      !continuationSettlementRegistered
    ) {
      throwIfDispatchOperationAborted();
      await settleContinuation(true);
    }
  } finally {
    if (!continuationSettlementRegistered) {
      await settleContinuation(false);
    }
  }
  let channelTransformSuppressed =
    (state.progressState.channelTransformSuppressed || channelTransformSuppressedFinal) &&
    !state.progressState.acceptedReplyPayload &&
    finalDeliveries.length === 0;

  if (finalDeliveries.some((reply) => !reply.blockDeliveryOutcome)) {
    if (
      queuedFinal &&
      finalDeliveries.every((reply) => !reply.queuedFinal || reply.dispatcherOutcome !== undefined)
    ) {
      const hasCustomDelivery = finalDeliveries.some(
        (reply) => !reply.blockDeliveryOutcome && !reply.dispatcherOutcome,
      );
      const reconcilePendingFinal = Promise.all(
        finalDeliveries.flatMap((reply) =>
          reply.dispatcherOutcome ? [reply.dispatcherOutcome] : [],
        ),
      )
        .then(async (outcomes) => {
          if (
            hasCustomDelivery ||
            outcomes.some(
              (outcome) => outcome === "cancelled" || outcome === "failed-before-deliver",
            )
          ) {
            await clearPendingFinalDeliveryAfterSuccess(pendingFinalDeliveryIdentity);
          }
        })
        .catch((error: unknown) => {
          logVerbose(
            `dispatch-from-config: pending final reconciliation failed: ${formatErrorMessage(error)}`,
          );
        });
      registerReplyDispatcherSettledTask(dispatcher, () => reconcilePendingFinal);
    } else {
      await clearPendingFinalDeliveryAfterSuccess(pendingFinalDeliveryIdentity);
    }
    throwIfDispatchOperationAborted();
  }
  const pendingSpeech: Array<{
    speech: ReplyPayload;
    source?: ReplyPayload;
    answerSent: boolean;
    assistantMessageIndex?: number;
  }> = [];
  for (const { speech, source, assistantMessageIndex, spoken, outcome } of earlierBlockSpeech) {
    const delivery =
      (await runWithDispatchAbortSignal(getDispatchAbortSignal(), () => outcome)) ?? "delivered";
    throwIfDispatchOperationAborted();
    if (delivery === "failed-before-deliver" || (delivery === "delivered" && !spoken)) {
      pendingSpeech.push({
        speech,
        source,
        assistantMessageIndex,
        answerSent: delivery === "delivered",
      });
    }
  }
  if (!explicitSilence && !deferFinalTtsText) {
    for (const range of state.progressState.blockTtsRanges) {
      const index = getReplyPayloadMetadata(range.payload)?.precedingInputAnswer
        ? range.assistantMessageIndex
        : undefined;
      if (index === undefined || sentMessageIndexes.has(index)) {
        continue;
      }
      const speech = resolveBlockSpeech(index);
      if (
        speech &&
        (hasReplyPayloadSpeechContent(speech) || extractTtsDirectiveFacts(speech.text ?? "").facts)
      ) {
        sentMessageIndexes.add(index);
        pendingSpeech.push({
          speech,
          source: range.payload,
          assistantMessageIndex: index,
          answerSent: false,
        });
        deferredTtsTextPending &&= readBlockSpeech(
          (candidate) => !sentMessageIndexes.has(candidate),
        );
      }
    }
  }
  pendingSpeech.push({ speech: { text: deferredTtsTextPending }, answerSent: false });
  for (const { speech, source, answerSent, assistantMessageIndex } of pendingSpeech) {
    const pendingText = speech.text ?? "";
    const parsedSpeech = hasReplyPayloadSpeechContent(speech);
    if (suppressDelivery || channelTransformSuppressed || (!pendingText.trim() && !parsedSpeech)) {
      continue;
    }
    const visibleText = parsedSpeech ? pendingText : cleanDeferredFinalText(pendingText);
    const { autoMode, config: ttsConfig } = await resolveTtsSettingsSnapshotAsync({
      cfg,
      preparedTtsPreferences: state.preparedTtsPreferences,
      sessionAuto: state.sessionTtsAuto,
      agentId: sessionAgentId,
      channelId: deliveryChannel,
      accountId: replyRoute.accountId,
    });
    const taggedBlockSpeech =
      autoMode === "tagged" &&
      state.cleanBlockTtsDirectiveText &&
      extractTtsDirectiveFacts(pendingText).facts;
    if (
      parsedSpeech ||
      taggedBlockSpeech ||
      (!answerSent && ttsConfig.mode === "final" && (replies.length === 0 || deferFinalTtsText))
    ) {
      const sendTtsFinal = async (ttsPayload: ReplyPayload) => {
        let payload = ttsPayload;
        if (source) {
          const metadata = getReplyPayloadMetadata(source);
          const targetUsed =
            (answerSent || Boolean(parsedSpeech && source.text)) &&
            isSingleUseReplyToMode(
              metadata?.replyDelivery?.replyToMode ??
                resolveReplyToMode(cfg, deliveryChannel, replyRoute.accountId, replyRoute.chatType),
            );
          payload = applyReplyPayloadTargetPolicy(
            setReplyPayloadMetadata(
              {
                ...ttsPayload,
                replyToId: source.replyToId,
                replyToTag: source.replyToTag,
                replyToCurrent: source.replyToCurrent,
              },
              {
                assistantMessageIndex,
                precedingInputAnswer: true,
                replyToIdExplicit: metadata?.replyToIdExplicit,
                replyTargetSuppressed: metadata?.replyTargetSuppressed || targetUsed || undefined,
                replyDelivery: metadata?.replyDelivery,
                replyDeliverySource: metadata?.replyDeliverySource,
              },
            ),
          );
        }
        const finalReply = await state.sendFinalPayload(payload, {
          abortSignal: getDispatchAbortSignal(),
          skipTts: true,
        });
        if (assistantMessageIndex !== undefined) {
          return;
        }
        queuedFinal ||= finalReply.queuedFinal;
        routedFinalCount += finalReply.routedFinalCount;
      };
      try {
        await waitForPendingDirectBlockReplyDelivery(getDispatchAbortSignal());
        throwIfDispatchOperationAborted();
        const ttsSyntheticReply = await state.maybeApplyTtsWithFinalizationLease(speech, "final");
        throwIfDispatchOperationAborted();
        if (ttsSyntheticReply.mediaUrl && (answerSent || !deferFinalTtsText)) {
          const spokenText = ttsSyntheticReply.spokenText ?? ttsSyntheticReply.text;
          const audio = {
            mediaUrl: ttsSyntheticReply.mediaUrl,
            audioAsVoice: ttsSyntheticReply.audioAsVoice,
            spokenText,
            trustedLocalMedia: true,
          };
          await sendTtsFinal(
            answerSent ||
              turnLedger.resolveTerminalDelivery() === "delivered" ||
              (assistantMessageIndex !== undefined && turnLedger.hasObservedDelivery())
              ? markReplyPayloadAsTtsSupplement(audio, spokenText, {
                  visibleTextAlreadyDelivered: true,
                })
              : audio,
          );
        } else if (
          !answerSent &&
          (ttsSyntheticReply.mediaUrl ||
            (deferFinalTtsText && ttsSyntheticReply.text?.trim()) ||
            needsTtsFallback(
              Boolean(state.cleanBlockTtsDirectiveText),
              visibleText,
              ttsSyntheticReply.text,
            ))
        ) {
          await sendTtsFinal(ttsSyntheticReply);
        }
      } catch (err) {
        if (isDispatchReplyOperationAbortedError(err)) {
          throw err;
        }
        logVerbose(
          `dispatch-from-config: accumulated block TTS failed: ${formatErrorMessage(err)}`,
        );
        if (!answerSent && deferFinalTtsText && visibleText.trim()) {
          await sendTtsFinal({ text: visibleText });
        }
      }
    }
  }

  await waitForPendingDirectBlockReplyDelivery(getDispatchAbortSignal());
  const replyCompletion = () => {
    if (dropHandledByOwner && isPolicyDrop()) {
      return resolveReplyCompletion("optional", "silent");
    }
    const delivery = turnLedger.resolveTerminalDelivery();
    const owned = state.replyOperationRunState.replyCompletion;
    return resolveReplyCompletion(
      owned?.expectation ?? "required",
      collaborativeSteeringRefused ||
        beforeAgentRunBlocked ||
        sendPolicyDenied ||
        owned?.outcome === "blocked"
        ? "blocked"
        : owned?.outcome === "silent"
          ? "silent"
          : owned?.outcome === "delivered" || delivery === "delivered"
            ? "delivered"
            : pendingContinuation || owned?.outcome === "pending" || getObservedReplyDelivery()
              ? "pending"
              : delivery === "missing"
                ? "empty"
                : delivery,
    );
  };
  const replyAdmission = state.replyOperationRunState.admission;
  const acceptedMode = replyAdmission?.status === "accepted" ? replyAdmission.mode : undefined;
  const skippedReason = replyAdmission?.status === "skipped" ? replyAdmission.reason : undefined;
  const queueCapRejected = skippedReason === "queue-cap";
  const missingReplyNoticeAllowed =
    queueCapRejected ||
    shouldDeliverMissingReplyNotice({
      replyOperation: state.getDispatchReplyOperation(),
      terminalReplyExpectation: state.replyOperationRunState.replyCompletion?.expectation,
      config: cfg,
      sessionKey,
      messageChannel: ctx.Provider ?? ctx.Surface,
      inputProvenance: ctx.InputProvenance,
      scheduledAutomation: state.params.replyOptions?.scheduledAutomation !== undefined,
      currentInboundEventKind: ctx.InboundEventKind,
      trigger: ctx.InternalTurnSource === "event" ? "event" : undefined,
    });
  const fallbackEligible = (completion = replyCompletion()) =>
    completion.outcome === "missing" &&
    missingReplyNoticeAllowed &&
    !acceptedMode &&
    !sessionWriterDeliveryRevoked &&
    !channelTransformSuppressed;
  const noVisibleReplyFallbackAllowed = () => !suppressDelivery && fallbackEligible();
  let queuedSettleResult: Awaited<ReturnType<typeof turnLedger.settleQueued>> = "settled";
  if (
    noVisibleReplyFallbackAllowed() ||
    turnLedger.resolveTerminalDelivery() === "pending" ||
    (explicitSilence && queuedFinal)
  ) {
    queuedSettleResult = await turnLedger.settleQueued(getDispatchAbortSignal());
    throwIfDispatchOperationAborted();
  }
  if (queuedSettleResult === "settled") {
    channelTransformSuppressed ||=
      noVisibleReplyFallbackAllowed() &&
      finalDeliveries.length > 0 &&
      (
        await Promise.all(
          finalDeliveries.map(
            (reply) =>
              reply.dispatcherOutcome ??
              Promise.resolve(reply.blockDeliveryOutcome ?? reply.routedOutcome),
          ),
        )
      ).every((outcome) => outcome === "channel-transform");
    sessionWriterDeliveryRevoked ||= replies.some(
      (reply) => !state.isSessionWriterDeliveryAuthorized(reply),
    );
  }
  let counts = dispatcher.getQueuedCounts();
  let noVisibleReplyFallbackDelivered = false;
  if (queuedSettleResult === "settled" && noVisibleReplyFallbackAllowed()) {
    try {
      throwIfDispatchOperationAborted();
      const fallbackPayload: ReplyPayload = queueCapRejected
        ? {
            text:
              explicitFollowup || (isPolicyDrop() && durableDropOutcome)
                ? "This message was not queued because the session queue is full."
                : QUEUE_CAP_REJECTION_TEXT,
          }
        : createMissingReplyNotice();
      const result = await routeReplyToOriginating(fallbackPayload, {
        abortSignal: getDispatchAbortSignal(),
        kind: "final",
        ...(!queueCapRejected ? { mirror: false } : {}),
      });
      if (result) {
        if (isRoutedReplyDelivered(result)) {
          queuedFinal = true;
          noVisibleReplyFallbackDelivered = true;
          routedFinalCount += 1;
        } else if (!result.ok) {
          logVerbose(
            `dispatch-from-config: route-reply (no-visible-reply fallback) failed: ${result.error ?? "unknown error"}`,
          );
        }
      } else {
        throwIfDispatchOperationAborted();
        markInboundDedupeReplayUnsafe();
        const fallbackSend = turnLedger.sendQueued("final", fallbackPayload);
        if (fallbackSend.queued) {
          const fallbackSettle = await turnLedger.settleQueued(getDispatchAbortSignal());
          const outcome = fallbackSettle === "settled" ? await fallbackSend.outcome : undefined;
          throwIfDispatchOperationAborted();
          if (outcome === undefined || outcome === "delivered" || outcome === "failed-deliver") {
            queuedFinal = true;
            noVisibleReplyFallbackDelivered = true;
            counts = dispatcher.getQueuedCounts();
          }
        }
      }
    } catch (err) {
      if (isDispatchReplyOperationAbortedError(err)) {
        throw err;
      }
      logVerbose(
        `dispatch-from-config: no-visible-reply fallback failed: ${formatErrorMessage(err)}`,
      );
    }
  }
  counts.final += routedFinalCount;
  const agentRunTerminalOutcome = state.getAgentRunTerminalOutcome();
  state.commitInboundDedupeIfClaimed();
  const questionFailure =
    skippedReason === "question-response-indeterminate" ||
    skippedReason === "question-response-refused" ||
    skippedReason === "question-response-rejected"
      ? skippedReason
      : undefined;
  const runFailed = agentRunTerminalOutcome === "failed";
  const skipReason = collaborativeSteeringRefused
    ? "collaborative-steering-disabled"
    : queueCapRejected
      ? "queue-cap"
      : state.replyOperationRunState.messageInjectionAborted
        ? "reply_operation_aborted"
        : runFailed
          ? undefined
          : state.replyOperationRunState.preRunRejection;
  const dispatchOutcome =
    runFailed || questionFailure ? "error" : skipReason ? "skipped" : "completed";
  const dispatchReason =
    questionFailure ??
    skipReason ??
    (acceptedMode === "steer"
      ? "active_run_injected"
      : channelTransformSuppressed
        ? "channel_transform"
        : state.bindingState.pluginFallbackReason);
  const dispatchDetails = {
    ...(dispatchReason ? { reason: dispatchReason } : {}),
    ...(state.replyResolverError ? { error: state.replyResolverError } : {}),
  };
  state.recordAgentDispatchCompleted(dispatchOutcome, dispatchDetails);
  state.recordProcessed(dispatchOutcome, {
    ...dispatchDetails,
    ...(rawLlmResponse !== undefined ? { finalResponse: rawLlmResponse } : {}),
  });
  state.markIdle(
    dispatchOutcome === "error"
      ? "message_error"
      : queueCapRejected
        ? "message_queue_cap_rejected"
        : "message_completed",
  );
  const completion = replyCompletion();
  state.replyOperationRunState.replyCompletion = completion;
  state.completeDispatchReplyOperation();
  const result = state.attachSourceReplyDeliveryMode({
    queuedFinal,
    counts,
    ...(state.resolvedCommandReply && !agentRunTerminalOutcome ? { commandReply: true } : {}),
    ...(queueCapRejected ? { queueCapRejected: true as const } : {}),
    ...(collaborativeSteeringRefused ? { collaborativeSteeringRefused: true as const } : {}),
    ...(state.routeState.sessionMetadataChangesForResult
      ? { sessionMetadataChanges: state.routeState.sessionMetadataChangesForResult }
      : {}),
    ...(getObservedReplyDelivery() || turnLedger.hasObservedPartialDelivery()
      ? { observedReplyDelivery: true }
      : {}),
    ...(acceptedMode ? { deferredToActiveRun: acceptedMode } : {}),
    ...(queuedSettleResult === "settled" &&
    !noVisibleReplyFallbackDelivered &&
    fallbackEligible(completion)
      ? { noVisibleReplyFallbackEligible: true }
      : {}),
    ...(noVisibleReplyFallbackDelivered ? { noVisibleReplyFallbackDelivered: true } : {}),
    ...(completion.outcome === "silent" || completion.outcome === "blocked"
      ? { deliberateSilentTerminalReply: true as const }
      : {}),
    ...(beforeAgentRunBlocked ? { beforeAgentRunBlocked } : {}),
  });
  if (agentRunTerminalOutcome) {
    recordAgentRunTerminalOutcome(result, agentRunTerminalOutcome);
  }
  return result;
}
