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
  type EarlierSpeech = {
    source: ReplyPayload;
    assistantMessageIndex: number;
    facts?: NonNullable<ReturnType<typeof getReplyPayloadMetadata>>["tts"];
    caption?: string;
    wasSpoken?: () => boolean;
    recovered?: boolean;
    outcome?: ReplyDispatchDeliveryOutcome | Promise<ReplyDispatchDeliveryOutcome>;
  };
  const earlierBlockSpeech: EarlierSpeech[] = [];
  const { blockTtsRanges } = state.progressState;
  type BlockTtsRange = (typeof blockTtsRanges)[number];
  const readBlockSpeech = (include: (range: BlockTtsRange) => boolean) =>
    blockTtsRanges
      .filter(include)
      .map(({ start, end }) => state.progressState.accumulatedBlockTtsText.slice(start, end))
      .join("");
  const wasSpoken = (range: BlockTtsRange) => range.sends.some((send) => send.spoken);
  const noteIndexes = new Set<number | undefined>(
    deferFinalTtsText
      ? replies.flatMap((reply) => getReplyPayloadMetadata(reply)?.precedingInputNoteIndexes ?? [])
      : [],
  );
  const readPendingBlockSpeech = () =>
    readBlockSpeech(
      (range) =>
        !wasSpoken(range) &&
        !sentMessageIndexes.has(range.assistantMessageIndex) &&
        !noteIndexes.has(range.assistantMessageIndex),
    );
  const resolveBlockSpeech = async (index: number) => {
    const ranges = await Promise.all(
      blockTtsRanges
        .filter((range) => range.assistantMessageIndex === index)
        .map(async (range) => ({
          range,
          sends: await runWithDispatchAbortSignal(getDispatchAbortSignal(), () =>
            Promise.all(
              range.sends.map(async ({ spoken, outcome }) => ({ spoken, outcome: await outcome })),
            ),
          ),
        })),
    );
    throwIfDispatchOperationAborted();
    const unspoken = ranges
      .filter(
        ({ sends }) =>
          !sends.some(({ spoken, outcome }) => spoken && outcome !== "failed-before-deliver"),
      )
      .map(({ range }) => range);
    const text = readBlockSpeech((range) => unspoken.includes(range));
    const tts = unspoken
      .map((range) => getReplyPayloadMetadata(range.payload)?.tts)
      .find((facts) => facts?.text?.trim());
    const speech: ReplyPayload | undefined = tts
      ? setReplyPayloadMetadata({ text: text.trim() ? text : undefined }, { tts })
      : text.trim()
        ? { text }
        : undefined;
    return {
      speech,
      targetUsed: ranges.some(({ sends }) =>
        sends.some(({ outcome }) => outcome !== "failed-before-deliver" && outcome !== "cancelled"),
      ),
      unsentText: ranges
        .filter(
          ({ range, sends }) =>
            getReplyPayloadMetadata(range.payload)?.tts &&
            sends.length > 0 &&
            sends.every(({ outcome }) => outcome === "failed-before-deliver"),
        )
        .flatMap(({ range }) => range.payload.text ?? [])
        .join("\n"),
    };
  };
  let deferredTtsTextPending = explicitSilence
    ? ""
    : blockTtsRanges.some(wasSpoken) || noteIndexes.size > 0
      ? readPendingBlockSpeech()
      : state.progressState.accumulatedBlockTtsText;
  type PendingSpeech = {
    speech: ReplyPayload;
    source?: ReplyPayload;
    answerSent: boolean;
    assistantMessageIndex?: number;
    targetUsed?: boolean;
    unsentText?: string;
  };
  const deliverPendingSpeech = async ({
    speech,
    source,
    answerSent,
    assistantMessageIndex,
    targetUsed,
    unsentText,
  }: PendingSpeech) => {
    const pendingText = speech.text ?? "";
    const parsedSpeech = hasReplyPayloadSpeechContent(speech);
    if (suppressDelivery || (!pendingText.trim() && !parsedSpeech)) {
      return;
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
          const suppressTarget =
            (answerSent || targetUsed) &&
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
                replyTargetSuppressed:
                  metadata?.replyTargetSuppressed || suppressTarget || undefined,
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
            ...(!answerSent && unsentText ? { text: unsentText } : {}),
            mediaUrl: ttsSyntheticReply.mediaUrl,
            audioAsVoice: ttsSyntheticReply.audioAsVoice,
            spokenText,
            trustedLocalMedia: true,
          };
          await sendTtsFinal(
            answerSent ||
              (!unsentText &&
                (turnLedger.resolveTerminalDelivery() === "delivered" ||
                  (assistantMessageIndex !== undefined && turnLedger.hasObservedDelivery())))
              ? markReplyPayloadAsTtsSupplement(audio, spokenText, {
                  visibleTextAlreadyDelivered: true,
                })
              : audio,
          );
        } else if (
          !answerSent &&
          (ttsSyntheticReply.mediaUrl ||
            unsentText ||
            (deferFinalTtsText && ttsSyntheticReply.text?.trim()) ||
            needsTtsFallback(
              Boolean(state.cleanBlockTtsDirectiveText),
              visibleText,
              ttsSyntheticReply.text,
            ))
        ) {
          await sendTtsFinal(
            unsentText ? { ...ttsSyntheticReply, text: unsentText } : ttsSyntheticReply,
          );
        }
      } catch (err) {
        if (isDispatchReplyOperationAbortedError(err)) {
          throw err;
        }
        logVerbose(
          `dispatch-from-config: accumulated block TTS failed: ${formatErrorMessage(err)}`,
        );
        const fallbackText = unsentText || (deferFinalTtsText ? visibleText : undefined);
        if (!answerSent && fallbackText?.trim()) {
          await sendTtsFinal({ text: fallbackText });
        }
      }
    }
  };
  const deliverEarlierBlockSpeech = async (beforeIndex = Infinity) => {
    for (const { payload, assistantMessageIndex: index } of blockTtsRanges) {
      if (
        index === undefined ||
        index >= beforeIndex ||
        sentMessageIndexes.has(index) ||
        !getReplyPayloadMetadata(payload)?.precedingInputAnswer
      ) {
        continue;
      }
      const { speech, targetUsed, unsentText } = await resolveBlockSpeech(index);
      if (
        !speech ||
        !(
          hasReplyPayloadSpeechContent(speech) ||
          (!deferFinalTtsText && extractTtsDirectiveFacts(speech.text ?? "").facts)
        )
      ) {
        continue;
      }
      const answered = replies.some((reply) => {
        const metadata = getReplyPayloadMetadata(reply);
        return metadata?.precedingInputAnswer && metadata.assistantMessageIndex === index;
      });
      if (deferFinalTtsText && answered) {
        continue;
      }
      sentMessageIndexes.add(index);
      deferredTtsTextPending &&= readPendingBlockSpeech();
      await deliverPendingSpeech({
        speech,
        source: payload,
        assistantMessageIndex: index,
        answerSent: false,
        targetUsed,
        unsentText: answered ? undefined : unsentText,
      });
    }
  };
  const recoverEarlierSpeech = async ({
    source,
    assistantMessageIndex,
    facts,
    caption,
    wasSpoken: finalWasSpoken,
    outcome,
  }: EarlierSpeech) => {
    const delivery =
      (await runWithDispatchAbortSignal(getDispatchAbortSignal(), () => outcome)) ?? "delivered";
    throwIfDispatchOperationAborted();
    if (delivery !== "failed-before-deliver" && (delivery !== "delivered" || finalWasSpoken?.())) {
      return;
    }
    const pending = await resolveBlockSpeech(assistantMessageIndex);
    const authored =
      pending.speech && hasReplyPayloadSpeechContent(pending.speech)
        ? pending.speech
        : facts?.text?.trim()
          ? setReplyPayloadMetadata({}, { tts: facts })
          : undefined;
    const speech = deferFinalTtsText ? authored : pending.speech;
    if (speech) {
      await deliverPendingSpeech({
        speech,
        source,
        assistantMessageIndex,
        answerSent: delivery === "delivered",
        targetUsed: pending.targetUsed,
        unsentText: deferFinalTtsText ? caption : pending.unsentText,
      });
    }
  };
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
      const metadata = getReplyPayloadMetadata(reply);
      const sentIndex = metadata?.precedingInputAnswer ? metadata.assistantMessageIndex : undefined;
      if (deferFinalTtsText && !explicitSilence) {
        await deliverEarlierBlockSpeech(sentIndex);
        throwIfDispatchOperationAborted();
      }
      const facts = metadata?.tts ?? extractTtsDirectiveFacts(reply.text ?? "").facts;
      const canonical = Boolean(reply.text?.trim() || facts?.text?.trim());
      const deferredTtsText =
        sentIndex === undefined || explicitSilence
          ? deferredTtsTextPending
          : readBlockSpeech(
              (range) =>
                !canonical &&
                !noteIndexes.has(sentIndex) &&
                range.assistantMessageIndex === sentIndex &&
                !wasSpoken(range) &&
                !sentMessageIndexes.has(sentIndex),
            );
      const finalReply = await state.sendFinalPayload(reply, {
        deliveryId: String(replyIndex),
        ...(shouldAttachDeferredText ? { deferredTtsText } : {}),
      });
      if (terminal && !metadata?.precedingInputAnswer && facts) {
        deferredTtsTextPending = "";
      }
      state.observeDeliveryProgress(finalReply.dispatcherOutcome, "reply:final_delivered");
      if (
        sentIndex !== undefined &&
        (facts || shouldAttachDeferredText) &&
        (finalReply.queuedFinal || finalReply.routedOutcome) &&
        !earlierBlockSpeech.some((entry) => entry.assistantMessageIndex === sentIndex) &&
        !explicitSilence
      ) {
        const entry: EarlierSpeech = {
          source: reply,
          assistantMessageIndex: sentIndex,
          facts,
          caption: finalReply.caption,
          wasSpoken: finalReply.wasSpoken,
          outcome: finalReply.dispatcherOutcome ?? finalReply.routedOutcome,
        };
        earlierBlockSpeech.push(entry);
        sentMessageIndexes.add(sentIndex);
        deferredTtsTextPending &&= readPendingBlockSpeech();
        if (deferFinalTtsText) {
          const outcome = await runWithDispatchAbortSignal(
            getDispatchAbortSignal(),
            () => entry.outcome,
          );
          throwIfDispatchOperationAborted();
          if (outcome === "failed-before-deliver") {
            entry.recovered = true;
            await recoverEarlierSpeech(entry);
          }
        }
      }
      if (finalReply.suppressionReason) {
        channelTransformSuppressedFinal ||= finalReply.suppressionReason === "channel_transform";
        if (!finalReply.blockDeliveryOutcome) {
          continue;
        }
      }
      finalDeliveries.push(finalReply);
      if (shouldAttachDeferredText) {
        if (sentIndex === undefined) {
          deferredTtsTextPending = "";
        } else {
          sentMessageIndexes.add(sentIndex);
          deferredTtsTextPending &&= readPendingBlockSpeech();
        }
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
    if (deferFinalTtsText && !explicitSilence) {
      await deliverEarlierBlockSpeech();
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
  if (!channelTransformSuppressed) {
    for (const entry of earlierBlockSpeech.filter(({ recovered }) => !recovered)) {
      await recoverEarlierSpeech(entry);
    }
    if (!explicitSilence && !deferFinalTtsText) {
      await deliverEarlierBlockSpeech();
    }
    await deliverPendingSpeech({ speech: { text: deferredTtsTextPending }, answerSent: false });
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
