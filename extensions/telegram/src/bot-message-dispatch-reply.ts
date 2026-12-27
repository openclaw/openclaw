import {
  createChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
  type ChannelInboundTurnPlan,
} from "openclaw/plugin-sdk/channel-inbound";
import type {
  LivePreviewDeliveryResult,
  OutboundPayloadPlan,
} from "openclaw/plugin-sdk/channel-outbound";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  isMessagePresentationInteractiveBlock,
  normalizeMessagePresentation,
} from "openclaw/plugin-sdk/interactive-runtime";
import type { dispatchReplyWithBufferedBlockDispatcher } from "openclaw/plugin-sdk/reply-dispatch-runtime";
import {
  hasOutboundReplyContent,
  isFastModeAutoProgressPayload,
  isReplyPayloadNonTerminalToolErrorWarning,
  isReplyPayloadTerminalContent,
  copyReplyPayloadMetadata,
  resolveAskUserQuestionOptionIndices,
  resolveSendableOutboundReplyParts,
  stripReplyPayloadResponsePrefix,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import { danger } from "openclaw/plugin-sdk/runtime-env";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  deliverFinalAnswerText,
  handlePreviewFinalizedResult,
  observeFinalDelivery,
  registerTelegramQuestionDeliveryForMessage,
  sendPayload,
} from "./bot-message-dispatch-delivery.js";
import {
  dropQueuedAnswerBlockRotation,
  enqueueDraftEvent,
  isQueuedAnswerBlock,
  prepareAnswerLaneForText,
  prepareAnswerLaneForToolProgress,
  resetLaneState,
  rotateAnswerLaneForNewMessage,
  splitTextIntoLaneSegments,
  takeQueuedAnswerBlockRotation,
} from "./bot-message-dispatch-draft.js";
import {
  normalizeDeliveryPayload,
  normalizePreparedDeliveryPayload,
  formatTelegramGroupThreadReply,
} from "./bot-message-dispatch-payload.js";
import { pushToolProgress, retainProgressDraft } from "./bot-message-dispatch-progress.js";
import {
  deduplicateBlockSentMedia,
  recognizeBlockSentMedia,
  trackBlockMedia,
} from "./bot-message-dispatch.media-dedup.js";
import type {
  TelegramDispatchTurn as Turn,
  TelegramReplyStateSlice,
} from "./bot-message-dispatch.types.js";
import {
  appendTelegramDroppedControlFallback,
  resolveTelegramInlineButtons,
  type TelegramDroppedControl,
  type TelegramInlineButtons,
} from "./button-types.js";
import {
  buildTelegramErrorScopeKey,
  resolveTelegramErrorPolicy,
  shouldSuppressTelegramError,
} from "./error-policy.js";
import { shouldSuppressLocalTelegramExecApprovalPrompt } from "./exec-approvals.js";
import { applyTextToPayload, markTelegramDroppedControlFallback } from "./interactive-fallback.js";
import {
  recordWithheldAnswer,
  stripFlaggedModelReasoning,
  takeWithheldAnswer,
  turnEmitsReasoningInContent,
} from "./model-reasoning-compat.js";
import { createTelegramReasoningStepState } from "./reasoning-lane-coordinator.js";
import { resolveTelegramTargetChatType } from "./targets.js";

type BufferedDispatchParams = Parameters<typeof dispatchReplyWithBufferedBlockDispatcher>[0];
type DispatcherOptions = BufferedDispatchParams["dispatcherOptions"];
type Deliver = DispatcherOptions["deliver"];
type Skip = NonNullable<DispatcherOptions["onSkip"]>;
type ErrorCallback = NonNullable<ChannelInboundTurnPlan["delivery"]["onError"]>;

function toTelegramReplyDeliveryResult(
  turn: Turn,
  visibleReplySent: boolean,
  finalization?: Promise<LivePreviewDeliveryResult>,
  deliveryResult?: LivePreviewDeliveryResult,
): LivePreviewDeliveryResult {
  const result: LivePreviewDeliveryResult = {
    ...deliveryResult,
    visibleReplySent: visibleReplySent || (deliveryResult?.visibleReplySent ?? false),
    ...(finalization ? { finalization } : {}),
  };
  if (!deliveryResult && !finalization && !visibleReplySent) {
    result.suppression = {
      reason: turn.previewLifecycle.finalSuppressed ? "channel_transform" : "no_visible_result",
    };
  }
  return result;
}

function toTelegramVisiblePartialDeliveryError(error: unknown): unknown {
  return isChannelPartialDeliveryError(error)
    ? error
    : createChannelPartialDeliveryError(error, { visibleReplySent: true });
}

function resolvePayloadTelegramControls(
  turn: Turn,
  payload: ReplyPayload,
): { payload: ReplyPayload; buttons: TelegramInlineButtons | undefined } {
  const telegramData = payload.channelData?.telegram as
    | { buttons?: TelegramInlineButtons }
    | undefined;
  const droppedControls: TelegramDroppedControl[] = [];
  const buttons = resolveTelegramInlineButtons(
    {
      buttons: telegramData?.buttons,
      presentation: normalizeMessagePresentation(payload.presentation),
      interactive: payload.interactive,
    },
    {
      allowWebAppButtons: resolveTelegramTargetChatType(String(turn.context.chatId)) === "direct",
      supportsDisabled: turn.richMessages,
      onDroppedControl: (control) => droppedControls.push(control),
      questionOptionIndices: resolveAskUserQuestionOptionIndices(payload),
    },
  );
  const text = appendTelegramDroppedControlFallback(payload.text ?? "", droppedControls);
  const fallback = appendTelegramDroppedControlFallback("", droppedControls);
  const normalizedPayload =
    text === (payload.text ?? "") ? payload : applyTextToPayload(payload, text);
  return {
    payload: fallback
      ? markTelegramDroppedControlFallback(
          normalizedPayload,
          text === fallback ? "" : text.slice(0, -fallback.length - 2),
          text,
        )
      : normalizedPayload,
    buttons,
  };
}
export function createReplyState(): TelegramReplyStateSlice {
  return {
    reasoningStepState: createTelegramReasoningStepState(),
    bufferedFinalSettlement: undefined,
    sentBlockMediaUrls: new Set<string>(),
    sentBlockMediaCopies: new Map<string, string[]>(),
    failedMediaUrls: new Set<string>(),
    splitReasoningOnNextStream: false,
  };
}

function settleBufferedFinalAsNotVisible(turn: Turn): void {
  if (turn.bufferedFinalSettlement) {
    turn.bufferedFinalSettlement.resolve({
      visibleReplySent: turn.bufferedFinalSettlement.visibleReplySent,
    });
  }
  turn.bufferedFinalSettlement = undefined;
}

export function resetReasoningStepState(turn: Turn): void {
  settleBufferedFinalAsNotVisible(turn);
  turn.reasoningStepState.resetForNextStep();
}

async function flushBufferedFinalAnswer(turn: Turn, currentPayloadVisible = false): Promise<void> {
  const settlement = turn.bufferedFinalSettlement;
  const buffered = turn.reasoningStepState.takeBufferedFinalAnswer();
  turn.bufferedFinalSettlement = undefined;
  if (!buffered) {
    settlement?.resolve({ visibleReplySent: settlement.visibleReplySent });
    turn.reasoningStepState.resetForNextStep();
    return;
  }
  try {
    const controls = resolvePayloadTelegramControls(turn, buffered);
    const result = await deliverFinalAnswerText(
      turn,
      controls.payload,
      controls.payload.text ?? "",
      controls.buttons,
      settlement?.onPlatformSendDispatch,
      settlement?.assertPlatformSendAuthorized,
      settlement?.bindPendingFinalDelivery,
    );
    if (settlement) {
      settlement.resolve({
        ...result.deliveryResult,
        visibleReplySent: settlement.visibleReplySent || result.deliveryResult.visibleReplySent,
      });
    }
    resetReasoningStepState(turn);
  } catch (error: unknown) {
    if (settlement) {
      settlement.reject(
        settlement.visibleReplySent ? toTelegramVisiblePartialDeliveryError(error) : error,
      );
    }
    throw currentPayloadVisible ? toTelegramVisiblePartialDeliveryError(error) : error;
  }
}

async function settleTerminalNoVisibleDelivery(
  turn: Turn,
  info: Parameters<NonNullable<Deliver>>[1],
  options?: { abandonBufferedFinal?: boolean },
): Promise<LivePreviewDeliveryResult> {
  if (options?.abandonBufferedFinal) {
    resetReasoningStepState(turn);
  } else if (info.kind === "final") {
    await flushBufferedFinalAnswer(turn);
  }
  return toTelegramReplyDeliveryResult(turn, false);
}

export async function adoptProgressDraft(
  turn: Turn,
  payload: ReplyPayload,
  info: Parameters<NonNullable<Deliver>>[1],
): Promise<boolean> {
  if (
    info.kind !== "final" ||
    payload.isError === true ||
    typeof info.adoptProgressDraft !== "function"
  ) {
    return false;
  }
  const adopt = info.adoptProgressDraft;
  const stream = turn.answerLane.stream;
  if (!stream || turn.answerLane.finalized || turn.isSuperseded()) {
    return false;
  }
  await info.onPlatformSendDispatch?.();
  if (
    !turn.progressCompositor.isVisible &&
    !turn.progressCompositor.hasStarted &&
    (turn.progressCompositor.hasStatusHeadline ||
      turn.progressCompositor.hasPlanProgress ||
      turn.progressCompositor.getSnapshot().lines.length > 0)
  ) {
    info.assertPlatformSendAuthorized?.();
    await turn.progressCompositor.start();
  }
  if (!turn.progressCompositor.isVisible || turn.isSuperseded()) {
    return false;
  }
  turn.progressCompositor.cancel();
  info.assertPlatformSendAuthorized?.();
  await stream.flush();
  const messageId = stream.messageId();
  const text = stream.lastDeliveredText();
  if (
    typeof messageId !== "number" ||
    !Number.isFinite(messageId) ||
    !text ||
    stream.isStopped() ||
    turn.isSuperseded()
  ) {
    return false;
  }
  info.assertPlatformSendAuthorized?.();
  if (!adopt(retainProgressDraft(turn, stream))) {
    return false;
  }
  turn.answerLane.stream = undefined;
  turn.finalHandoff = "progress-continuation";
  resetLaneState(turn, turn.answerLane);
  resetReasoningStepState(turn);
  turn.deliveryState.markDelivered();
  return true;
}
export async function deliverReply(
  turn: Turn,
  payload: Parameters<NonNullable<Deliver>>[0],
  info: Parameters<NonNullable<Deliver>>[1],
): Promise<LivePreviewDeliveryResult> {
  return deliverReplyWithNormalization(turn, payload, info, normalizeDeliveryPayload);
}

export async function deliverPreparedReply(
  turn: Turn,
  plan: OutboundPayloadPlan,
  info: Parameters<NonNullable<Deliver>>[1],
): Promise<LivePreviewDeliveryResult> {
  return deliverReplyWithNormalization(turn, plan.payload, info, normalizePreparedDeliveryPayload);
}

async function deliverReplyWithNormalization(
  turn: Turn,
  incomingPayload: ReplyPayload,
  info: Parameters<NonNullable<Deliver>>[1],
  normalizePayload: typeof normalizeDeliveryPayload,
): Promise<LivePreviewDeliveryResult> {
  if (turn.isSuperseded()) {
    return await settleTerminalNoVisibleDelivery(turn, info, { abandonBufferedFinal: true });
  }
  let payload = incomingPayload;
  let heading: string | undefined;
  if (info.participant && (payload.text || payload.mediaUrl || payload.mediaUrls?.length)) {
    heading = formatTelegramGroupThreadReply("", info.participant);
    payload = applyTextToPayload(
      payload,
      formatTelegramGroupThreadReply(payload.text ?? "", info.participant),
    );
  }
  // Any answer final ends the held-back text, so a later final cannot repeat it.
  const withheldAnswer =
    info.kind === "final" &&
    payload.isError !== true &&
    payload.isReasoning !== true &&
    payload.isStatusNotice !== true
      ? takeWithheldAnswer(turn)
      : undefined;
  if (
    info.kind === "final" &&
    (withheldAnswer !== undefined ||
      (!turn.previewLifecycle.finalDelivered &&
        !turn.answerLane.finalized &&
        !turn.activeAnswerDraftIsToolProgressOnly)) &&
    (!payload.text?.trim() || payload.presentationTextMode === "fallback") &&
    !(payload.interactive || payload.presentation?.title) &&
    (payload.presentation?.blocks ?? []).every(isMessagePresentationInteractiveBlock) &&
    !resolveSendableOutboundReplyParts(payload).hasMedia &&
    resolvePayloadTelegramControls(turn, payload).buttons
  ) {
    await turn.answerLane.stream?.flush();
    let text =
      turn.streamMode === "progress" || turn.answerLane.stream?.messageId() === undefined
        ? turn.activeAnswerBlockDelivery?.text
        : turn.answerLane.lastPartialText;
    if (withheldAnswer !== undefined) {
      heading = info.participant && formatTelegramGroupThreadReply("", info.participant);
      text = `${heading ?? ""}${withheldAnswer}`;
    }
    if (text) {
      payload = copyReplyPayloadMetadata(payload, {
        ...payload,
        text,
        presentationTextMode: undefined,
      });
    }
  }
  const normalizedPayload = normalizePayload(turn, payload);
  if (!normalizedPayload) {
    return await settleTerminalNoVisibleDelivery(turn, info);
  }
  if (info.kind === "final") {
    await recognizeBlockSentMedia(turn, normalizedPayload);
  }
  const deduped = deduplicateBlockSentMedia(
    normalizedPayload,
    new Set([...turn.failedMediaUrls, ...(info.kind === "final" ? turn.sentBlockMediaUrls : [])]),
  );
  if (!deduped) {
    return await settleTerminalNoVisibleDelivery(turn, info);
  }
  const controls = resolvePayloadTelegramControls(turn, deduped);
  let effectivePayload = controls.payload;
  let strippedFinalToEmpty = false;
  const emitsReasoningInContent = turnEmitsReasoningInContent(turn);
  // Models flagged emitsReasoningInContent can carry tagged reasoning sections
  // inside delivered text. Strip them before any delivery decision so a final
  // whose text reduces to nothing settles as silent instead of leaking the tags.
  if (
    emitsReasoningInContent &&
    (info.kind === "final" || info.kind === "block") &&
    payload.isError !== true &&
    effectivePayload.channelData?.askUser === undefined &&
    effectivePayload.interactive === undefined
  ) {
    if (
      info.kind === "block" &&
      controls.buttons === undefined &&
      payload.isReasoning !== true &&
      payload.isStatusNotice !== true &&
      payload.isCompactionNotice !== true &&
      payload.presentation === undefined &&
      payload.channelData?.execApproval === undefined
    ) {
      // The block's text stays hidden below, but a final with only buttons needs it.
      recordWithheldAnswer(turn, incomingPayload, "block", info.assistantMessageIndex);
    }
    ({ payload: effectivePayload, strippedFinalToEmpty } = stripFlaggedModelReasoning(
      effectivePayload,
      info.kind,
      heading,
    ));
  }
  const onMediaAccepted =
    info.kind === "block"
      ? (mediaUrls: readonly string[]) => trackBlockMedia(turn, effectivePayload, mediaUrls)
      : undefined;
  if (
    shouldSuppressLocalTelegramExecApprovalPrompt({
      cfg: turn.cfg,
      accountId: turn.context.route.accountId,
      payload: effectivePayload,
    })
  ) {
    turn.suppressSilentReplyFallback = true;
    return await settleTerminalNoVisibleDelivery(turn, info);
  }
  const telegramButtons = controls.buttons;
  const reply = resolveSendableOutboundReplyParts(effectivePayload);
  const hasExecApproval = effectivePayload.channelData?.execApproval !== undefined;
  const hasMediaOrControls = reply.hasMedia || telegramButtons !== undefined || hasExecApproval;
  const telegramData = asOptionalRecord(effectivePayload.channelData?.telegram);
  const hasContent =
    reply.text.length > 0 ||
    reply.hasMedia ||
    hasOutboundReplyContent({
      presentation: effectivePayload.presentation,
      interactive: effectivePayload.interactive,
    }) ||
    Boolean(telegramButtons || asOptionalRecord(telegramData?.reaction)?.emoji);
  if (
    strippedFinalToEmpty &&
    !hasMediaOrControls &&
    !asOptionalRecord(telegramData?.reaction)?.emoji &&
    effectivePayload.presentation === undefined
  ) {
    // The final held only reasoning. Record it as an intentional suppression, as a
    // silent final is, so the turn settles silent rather than as an empty failure.
    // A drained buffered answer keeps its delivery.
    await flushBufferedFinalAnswer(turn);
    turn.previewLifecycle.observeSuppression();
    return toTelegramReplyDeliveryResult(turn, false);
  }
  if (
    !hasMediaOrControls &&
    effectivePayload.interactive === undefined &&
    effectivePayload.presentation === undefined &&
    effectivePayload.channelData?.askUser === undefined &&
    (await adoptProgressDraft(turn, incomingPayload, info))
  ) {
    return toTelegramReplyDeliveryResult(turn, true);
  }
  const lanePayload =
    info.kind === "block" &&
    typeof payload.text === "string" &&
    typeof effectivePayload.text === "string" &&
    payload.text !== effectivePayload.text &&
    payload.text.trimEnd() === effectivePayload.text &&
    !effectivePayload.mediaUrl &&
    !effectivePayload.mediaUrls?.length
      ? applyTextToPayload(effectivePayload, payload.text)
      : effectivePayload;
  const split = splitTextIntoLaneSegments(turn, lanePayload.text, payload.isReasoning);
  const { segment } = split;
  if (
    emitsReasoningInContent &&
    info.kind === "block" &&
    segment?.lane === "answer" &&
    !hasMediaOrControls &&
    payload.isError !== true &&
    effectivePayload.interactive === undefined &&
    effectivePayload.presentation === undefined &&
    effectivePayload.channelData?.askUser === undefined &&
    effectivePayload.isCompactionNotice !== true &&
    effectivePayload.isStatusNotice !== true
  ) {
    // Untagged reasoning in a flagged model's text block reads like an answer, as it
    // does in the partial preview. Report the block not visible and hold nothing:
    // core then delivers the final, which carries the reply, and a silent final
    // leaves no standalone block message behind.
    dropQueuedAnswerBlockRotation(turn, payload, info.assistantMessageIndex);
    return toTelegramReplyDeliveryResult(turn, false);
  }
  if (info.kind === "final" && hasContent) {
    turn.previewLifecycle.beginFinalDelivery();
  }
  if (info.kind === "final" && effectivePayload.isStatusNotice === true) {
    await turn.materializeAnswerLaneBeforeRotation();
    const result = await sendPayload(turn, effectivePayload, {
      durable: true,
      onPlatformSendDispatch: info.onPlatformSendDispatch,
      assertPlatformSendAuthorized: info.assertPlatformSendAuthorized,
      bindPendingFinalDelivery: info.bindPendingFinalDelivery,
    });
    await observeFinalDelivery(turn, result, effectivePayload.isError === true);
    return toTelegramReplyDeliveryResult(turn, result.visibleReplySent, undefined, result);
  }
  const isToolPayloadAfterFinal = info.kind === "tool" && turn.previewLifecycle.finalStarted;
  const isNonTerminalWarningAfterDeliveredFinal =
    isReplyPayloadNonTerminalToolErrorWarning(payload) && turn.previewLifecycle.finalDelivered;
  if (
    (isToolPayloadAfterFinal || isNonTerminalWarningAfterDeliveredFinal) &&
    !reply.hasMedia &&
    !hasExecApproval
  ) {
    return await settleTerminalNoVisibleDelivery(turn, info);
  }
  if (payload.isError === true) {
    turn.hadErrorReplyFailureOrSkip = true;
  }

  if (info.kind === "block" && segment?.lane !== "answer") {
    dropQueuedAnswerBlockRotation(turn, effectivePayload, info.assistantMessageIndex);
  }
  if (segment) {
    if (
      segment.lane === "answer" &&
      info.kind === "final" &&
      turn.reasoningStepState.shouldBufferFinalAnswer()
    ) {
      const settlement = createDeferred<LivePreviewDeliveryResult>();
      settleBufferedFinalAsNotVisible(turn);
      turn.bufferedFinalSettlement = {
        visibleReplySent: false,
        onPlatformSendDispatch: info.onPlatformSendDispatch,
        assertPlatformSendAuthorized: info.assertPlatformSendAuthorized,
        bindPendingFinalDelivery: info.bindPendingFinalDelivery,
        resolve: settlement.resolve,
        reject: settlement.reject,
      };
      turn.reasoningStepState.bufferFinalAnswer(applyTextToPayload(effectivePayload, segment.text));
      return toTelegramReplyDeliveryResult(turn, false, settlement.promise);
    }
    if (segment.lane === "reasoning") {
      turn.reasoningStepState.noteReasoningHint();
    }
    if (segment.lane === "answer" && info.kind === "tool") {
      const verbose = await turn.verboseProgressActive();
      if (turn.isSuperseded()) {
        return await settleTerminalNoVisibleDelivery(turn, info, { abandonBufferedFinal: true });
      }
      if (verbose) {
        const delivery = await sendPayload(
          turn,
          applyTextToPayload(effectivePayload, segment.text),
        );
        return toTelegramReplyDeliveryResult(turn, delivery.visibleReplySent);
      }
      const canRepresentAsTransientProgress =
        !hasMediaOrControls && effectivePayload.channelData?.askUser === undefined;
      const isFastModeProgressPayload = isFastModeAutoProgressPayload(effectivePayload);
      if (turn.streamMode === "progress") {
        if (
          canRepresentAsTransientProgress &&
          turn.answerLane.stream &&
          !isFastModeProgressPayload
        ) {
          return toTelegramReplyDeliveryResult(turn, false);
        }
        if (
          (canRepresentAsTransientProgress || isFastModeProgressPayload) &&
          (await pushToolProgress(turn, segment.text, {
            startImmediately: true,
          }))
        ) {
          return toTelegramReplyDeliveryResult(turn, true);
        }
      }
      await prepareAnswerLaneForToolProgress(turn);
    }

    if (
      turn.streamMode === "progress" &&
      info.kind === "block" &&
      effectivePayload.isCompactionNotice === true
    ) {
      const delivery = await sendPayload(turn, effectivePayload);
      return toTelegramReplyDeliveryResult(turn, delivery.visibleReplySent);
    }
    const ownedByQueuedRotation = isQueuedAnswerBlock(
      turn,
      lanePayload,
      info.assistantMessageIndex,
    );
    const skipTextOnlyBlock =
      turn.streamMode === "partial" &&
      info.kind === "block" &&
      payload.textMode !== "delta" &&
      segment.lane === "answer" &&
      !hasMediaOrControls &&
      turn.answerLane.hasStreamedMessage &&
      !turn.activeAnswerDraftIsToolProgressOnly &&
      !ownedByQueuedRotation &&
      segment.text.trimEnd() === turn.answerLane.lastPartialText.trimEnd();
    const suppressProgressAnswerBlock =
      turn.streamMode === "progress" &&
      Boolean(turn.answerLane.stream) &&
      info.kind === "block" &&
      segment.lane === "answer" &&
      !hasMediaOrControls;
    if (skipTextOnlyBlock || suppressProgressAnswerBlock) {
      turn.activeAnswerBlockDelivery = {
        payload: effectivePayload,
        text:
          payload.textMode === "delta"
            ? (turn.activeAnswerBlockDelivery?.text ?? "") +
              (turn.activeAnswerBlockDelivery?.text
                ? stripReplyPayloadResponsePrefix(effectivePayload, segment.text)
                : segment.text)
            : segment.text,
        buttons: telegramButtons,
      };
      turn.activeAnswerDraftIsToolProgressOnly = false;
      if (!suppressProgressAnswerBlock) {
        turn.progressCompositor.resetActivity();
      }
      return toTelegramReplyDeliveryResult(turn, !suppressProgressAnswerBlock);
    }

    if (segment.lane === "answer" && info.kind === "block") {
      const prepared = await prepareAnswerLaneForText(turn);
      const shouldRotate = takeQueuedAnswerBlockRotation(
        turn,
        lanePayload,
        info.assistantMessageIndex,
      );
      if (turn.streamMode !== "progress" && shouldRotate && !prepared) {
        await rotateAnswerLaneForNewMessage(turn);
        turn.rotateAnswerLaneWhenQueuedBlocksSettle = false;
      }
      turn.activeAnswerDraftIsToolProgressOnly = false;
      turn.progressCompositor.resetActivity();
    }
    const isAskUserPayload = effectivePayload.channelData?.askUser !== undefined;
    const canStreamBlock =
      info.kind === "block" &&
      segment.lane === "answer" &&
      Boolean(turn.answerLane.stream) &&
      !hasMediaOrControls &&
      !effectivePayload.isError &&
      !effectivePayload.presentation &&
      !effectivePayload.interactive &&
      !isAskUserPayload &&
      isReplyPayloadTerminalContent(effectivePayload);
    const segmentText =
      canStreamBlock && effectivePayload.textMode === "delta"
        ? turn.lastAnswerPartialText +
          (turn.lastAnswerPartialText
            ? stripReplyPayloadResponsePrefix(effectivePayload, segment.text)
            : segment.text)
        : segment.text;
    if (canStreamBlock) {
      turn.lastAnswerPartialText = segmentText;
    }
    const result =
      segment.lane === "answer" && info.kind === "final"
        ? await deliverFinalAnswerText(
            turn,
            effectivePayload,
            segment.text,
            telegramButtons,
            info.onPlatformSendDispatch,
            info.assertPlatformSendAuthorized,
            info.bindPendingFinalDelivery,
          )
        : await turn.deliverLaneText({
            laneName: segment.lane,
            text: segmentText,
            payload: lanePayload,
            infoKind: info.kind,
            buttons: telegramButtons,
            ...(isAskUserPayload ? { finalizePreview: true } : {}),
            onPlatformSendDispatch: info.onPlatformSendDispatch,
            assertPlatformSendAuthorized: info.assertPlatformSendAuthorized,
            bindPendingFinalDelivery: info.bindPendingFinalDelivery,
            onMediaAccepted,
          });
    const finalizedPreview =
      segment.lane === "answer" &&
      info.kind !== "final" &&
      (result.kind === "preview-finalized" || result.kind === "preview-finalized-partial");
    if (finalizedPreview) {
      await handlePreviewFinalizedResult(turn, result, lanePayload);
      if (isAskUserPayload && result.kind === "preview-finalized") {
        registerTelegramQuestionDeliveryForMessage(turn, effectivePayload, {
          messageId: result.delivery.messageId,
          text: result.delivery.content,
        });
      }
    }
    if (segment.lane === "answer" && info.kind === "block" && result.kind === "preview-updated") {
      turn.activeAnswerBlockDelivery = {
        payload: lanePayload,
        text: segmentText,
        buttons: telegramButtons,
      };
    }
    if (segment.lane === "reasoning") {
      if (result.deliveryResult.visibleReplySent) {
        turn.reasoningStepState.noteReasoningDelivered();
        await flushBufferedFinalAnswer(turn, true);
      }
    } else if (info.kind === "final") {
      resetReasoningStepState(turn);
    }
    return toTelegramReplyDeliveryResult(
      turn,
      result.deliveryResult.visibleReplySent,
      undefined,
      info.kind === "final" && segment.lane === "answer" ? result.deliveryResult : undefined,
    );
  }

  if (info.kind === "final") {
    await turn.answerLane.stream?.stop();
    await turn.reasoningLane.stream?.stop();
    await flushBufferedFinalAnswer(turn);
  }
  if (split.suppressedReasoningOnly && !reply.hasMedia) {
    return toTelegramReplyDeliveryResult(turn, false, undefined, { visibleReplySent: false });
  }
  if (!hasContent) {
    if (info.kind === "final") {
      await flushBufferedFinalAnswer(turn);
    }
    return toTelegramReplyDeliveryResult(turn, false);
  }
  const deliveryPayload =
    split.suppressedReasoningOnly && typeof effectivePayload.text === "string"
      ? applyTextToPayload(effectivePayload, "")
      : effectivePayload;
  const deliveryResult = await sendPayload(turn, deliveryPayload, {
    durable: info.kind === "final",
    onPlatformSendDispatch: info.onPlatformSendDispatch,
    assertPlatformSendAuthorized: info.assertPlatformSendAuthorized,
    bindPendingFinalDelivery: info.bindPendingFinalDelivery,
    onMediaAccepted,
  });
  if (info.kind === "final") {
    await observeFinalDelivery(turn, deliveryResult, effectivePayload.isError === true);
  }
  return toTelegramReplyDeliveryResult(
    turn,
    deliveryResult.visibleReplySent,
    undefined,
    deliveryResult,
  );
}

export function handleReplySkip(
  turn: Turn,
  payload: Parameters<Skip>[0],
  info: Parameters<Skip>[1],
): void {
  if (info.kind === "final" && info.reason === "silent") {
    turn.previewLifecycle.observeSuppression();
  }
  if (info.kind === "block") {
    void enqueueDraftEvent(turn, async () => {
      dropQueuedAnswerBlockRotation(turn, payload, info.assistantMessageIndex);
    });
  }
  if (payload.isError === true) {
    turn.hadErrorReplyFailureOrSkip = true;
  }
  if (info.reason !== "silent") {
    turn.deliveryState.markNonSilentSkip();
  }
}

export function handleReplyError(
  turn: Turn,
  err: Parameters<ErrorCallback>[0],
  info: Parameters<ErrorCallback>[1],
): void {
  if (info.kind === "final") {
    turn.finalDeliveryError = err;
    turn.previewLifecycle.observeFailure(
      isChannelPartialDeliveryError(err) ? err.deliveryResult : undefined,
    );
    if (isChannelPartialDeliveryError(err)) {
      turn.deliveryState.markDelivered();
    }
  }
  if (shouldReportTelegramError(turn, err)) {
    turn.deliveryState.markNonSilentFailure();
    turn.runtime.error?.(danger(`telegram ${info.kind} reply failed: ${String(err)}`));
  }
}

export function shouldReportTelegramError(turn: Turn, err: unknown): boolean {
  const errorPolicy = resolveTelegramErrorPolicy({
    accountConfig: turn.telegramCfg,
    groupConfig: turn.context.groupConfig,
    topicConfig: turn.context.topicConfig,
  });
  return (
    errorPolicy.policy === "always" ||
    (errorPolicy.policy === "once" &&
      !shouldSuppressTelegramError({
        scopeKey: buildTelegramErrorScopeKey({
          accountId: turn.context.route.accountId,
          chatId: turn.context.chatId,
          threadSpec: turn.context.threadSpec,
        }),
        cooldownMs: errorPolicy.cooldownMs,
        errorMessage: String(err),
      }))
  );
}
