import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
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
  getReplyPayloadMetadata,
  isReplyPayloadStatusNotice,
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
        ? (state.replyOperationRunState.collaborativeSteeringRefusalNotice ??
          COLLABORATIVE_STEERING_DISABLED_TEXT)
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
  let deferredTtsTextPending = explicitSilence ? "" : state.progressState.accumulatedBlockTtsText;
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
      const hasOtherReplyContent = replies.some(
        (candidate, candidateIndex) =>
          candidateIndex !== replyIndex &&
          !candidate.isReasoning &&
          !candidate.isCommentary &&
          !isReplyPayloadStatusNotice(candidate) &&
          (resolveSendableOutboundReplyParts(candidate).hasMedia ||
            Boolean(candidate.presentation || candidate.interactive || candidate.channelData) ||
            Boolean(cleanDeferredFinalText(candidate.text).trim())),
      );
      const streamedBlockNonTextState =
        state.progressState.streamedBlockNonTextOutcomes.length === 0
          ? { hasDeliveredOrPendingNonText: false, hasDeliveredOrPendingMedia: false }
          : await runWithDispatchAbortSignal(getDispatchAbortSignal(), async () => {
              const settled = await Promise.all(state.progressState.streamedBlockNonTextOutcomes);
              return {
                hasDeliveredOrPendingNonText: settled.some((entry) => entry.deliveredOrPending),
                hasDeliveredOrPendingMedia: settled.some(
                  (entry) => entry.deliveredOrPending && entry.hasMedia,
                ),
              };
            });
      const suppressSpeechFallback =
        queuedFinal ||
        routedFinalCount > 0 ||
        streamedBlockNonTextState.hasDeliveredOrPendingNonText ||
        streamedBlockNonTextState.hasDeliveredOrPendingMedia ||
        turnLedger.resolveTerminalDelivery() === "delivered" ||
        hasOtherReplyContent;
      const finalReply = await state.sendFinalPayload(reply, {
        deliveryId: String(replyIndex),
        ...(shouldAttachDeferredText ? { deferredTtsText: deferredTtsTextPending } : {}),
        ...(suppressSpeechFallback ? { suppressSpeechFallback: true } : {}),
      });
      const metadata = getReplyPayloadMetadata(reply);
      if (
        terminal &&
        !metadata?.precedingInputAnswer &&
        (metadata?.tts ?? extractTtsDirectiveFacts(reply.text ?? "").facts)
      ) {
        deferredTtsTextPending = "";
      }
      state.observeDeliveryProgress(finalReply.dispatcherOutcome, "reply:final_delivered");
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
  if (!suppressDelivery && !channelTransformSuppressed && deferredTtsTextPending.trim()) {
    const { autoMode, config: ttsConfig } = await resolveTtsSettingsSnapshotAsync({
      cfg,
      preparedTtsPreferences: state.preparedTtsPreferences,
      sessionAuto: state.sessionTtsAuto,
      agentId: sessionAgentId,
      channelId: deliveryChannel,
      accountId: replyRoute.accountId,
    });
    const deferredBlockFacts = extractTtsDirectiveFacts(deferredTtsTextPending).facts;
    const taggedBlockSpeech = autoMode === "tagged" && Boolean(deferredBlockFacts);
    const streamedBlockNonTextState =
      state.progressState.streamedBlockNonTextOutcomes.length === 0
        ? { hasDeliveredOrPendingNonText: false, hasDeliveredOrPendingMedia: false }
        : await runWithDispatchAbortSignal(getDispatchAbortSignal(), async () => {
            const settled = await Promise.all(state.progressState.streamedBlockNonTextOutcomes);
            return {
              hasDeliveredOrPendingNonText: settled.some((entry) => entry.deliveredOrPending),
              hasDeliveredOrPendingMedia: settled.some(
                (entry) => entry.deliveredOrPending && entry.hasMedia,
              ),
            };
          });
    const speechOnlyDeferredFallback =
      Boolean(deferredBlockFacts?.text?.trim()) &&
      !cleanDeferredFinalText(deferredTtsTextPending).trim() &&
      !queuedFinal &&
      routedFinalCount === 0 &&
      !streamedBlockNonTextState.hasDeliveredOrPendingNonText &&
      !streamedBlockNonTextState.hasDeliveredOrPendingMedia &&
      turnLedger.resolveTerminalDelivery() !== "delivered" &&
      replies.every((reply) => getReplyPayloadMetadata(reply)?.blockReplyTimeout);
    if (
      taggedBlockSpeech ||
      speechOnlyDeferredFallback ||
      (ttsConfig.mode === "final" &&
        (deferFinalTtsText ||
          replies.every((reply) => getReplyPayloadMetadata(reply)?.blockReplyTimeout)))
    ) {
      const sendTtsFinal = async (payload: ReplyPayload) => {
        const finalReply = await state.sendFinalPayload(payload, {
          abortSignal: getDispatchAbortSignal(),
          skipTts: true,
        });
        queuedFinal ||= finalReply.queuedFinal;
        routedFinalCount += finalReply.routedFinalCount;
      };
      try {
        await waitForPendingDirectBlockReplyDelivery(getDispatchAbortSignal());
        throwIfDispatchOperationAborted();
        const ttsSyntheticReply = await state.maybeApplyTtsWithFinalizationLease(
          { text: deferredTtsTextPending },
          "final",
        );
        throwIfDispatchOperationAborted();
        if (ttsSyntheticReply.mediaUrl && !deferFinalTtsText) {
          const spokenText = ttsSyntheticReply.spokenText ?? ttsSyntheticReply.text;
          const audio = {
            mediaUrl: ttsSyntheticReply.mediaUrl,
            audioAsVoice: ttsSyntheticReply.audioAsVoice,
            spokenText,
            trustedLocalMedia: true,
          };
          await sendTtsFinal(
            turnLedger.resolveTerminalDelivery() === "delivered"
              ? markReplyPayloadAsTtsSupplement(audio, spokenText, {
                  visibleTextAlreadyDelivered: true,
                })
              : audio,
          );
        } else if (
          !(
            getReplyPayloadMetadata(ttsSyntheticReply)?.ttsTextFallback === true &&
            (queuedFinal ||
              routedFinalCount > 0 ||
              streamedBlockNonTextState.hasDeliveredOrPendingNonText ||
              streamedBlockNonTextState.hasDeliveredOrPendingMedia ||
              turnLedger.resolveTerminalDelivery() === "delivered")
          ) &&
          (ttsSyntheticReply.mediaUrl ||
            (deferFinalTtsText && ttsSyntheticReply.text?.trim()) ||
            needsTtsFallback(
              Boolean(state.cleanBlockTtsDirectiveText),
              cleanDeferredFinalText(deferredTtsTextPending),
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
        const deferredVisibleText = cleanDeferredFinalText(deferredTtsTextPending);
        if (deferFinalTtsText && deferredVisibleText.trim()) {
          await sendTtsFinal({ text: deferredVisibleText });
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
    (completion.outcome === "missing" || turnLedger.hasFailedFinal()) &&
    missingReplyNoticeAllowed &&
    !acceptedMode &&
    !sessionWriterDeliveryRevoked &&
    !channelTransformSuppressed;
  const noVisibleReplyFallbackAllowed = () => !suppressDelivery && fallbackEligible();
  let queuedSettleResult: Awaited<ReturnType<typeof turnLedger.settleQueued>> = "settled";
  if (
    noVisibleReplyFallbackAllowed() ||
    turnLedger.hasQueuedTerminal() ||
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
        : createMissingReplyNotice(
            turnLedger.hasFailedFinal()
              ? "Part of my reply may be missing. Please ask again."
              : undefined,
          );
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
    completion.outcome === "missing" &&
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
