import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  hasOutboundReplyContent,
  resolveSendableOutboundReplyParts,
} from "openclaw/plugin-sdk/reply-payload";
import { PARTICIPATION_RUNTIME_ERROR } from "../../agents/participation-ceiling.js";
import { scopeCommandTranscriptId } from "../../config/sessions/command-transcript.js";
import { logVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { withClaimingHookAdmission } from "../../plugins/hook-claim-admission.js";
import { createPluginSubagentRequesterContext } from "../../plugins/runtime/subagent-requester-context.js";
import { trimTextPreservingCode } from "../../shared/text/trim-code-text.js";
import { shouldDeferFinalTtsText } from "../../tts/captioned-final-eligibility.js";
import {
  buildCaptionedFinalTextFallback,
  cleanDeferredFinalText,
  mergeDeferredFinalText,
} from "../../tts/captioned-final.js";
import { splitReplyPayloadResponsePrefix } from "../../tts/payload-directives.js";
import { registerReplyDispatcherSettledTask } from "../dispatch-dispatcher.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  isReplyPayloadTerminalContent,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";
import { renderPostCompactionModelFailurePayload } from "./agent-runner-failure-reply.js";
import { recoverBlockReplySources, setBlockReplyDelivery } from "./block-reply-delivery.js";
import { createBlockReplyContentKey } from "./block-reply-pipeline.js";
import { commandTranscriptMirror } from "./channel-command-user-turn.js";
import { resolveCommandContextText } from "./context-text.js";
import {
  DispatchReplyOperationAbortedError,
  runWithDispatchAbortSignal,
} from "./dispatch-from-config.abort.js";
import { createDispatchCommentaryProgress } from "./dispatch-from-config.commentary.js";
import {
  acquireAcpDispatchTurn,
  resolveAcpQuestionTakeover,
  acquireDispatchTurn,
} from "./dispatch-from-config.dispatch-admission.js";
import { admittedSessionSettingsRestrictRuntime } from "./dispatch-from-config.events.js";
import {
  hasExecApprovalPayload,
  requiresDurableToolResultDelivery,
} from "./dispatch-from-config.payloads.js";
import { suppressPendingFinalDelivery } from "./dispatch-from-config.pending-final.js";
import type { PrepareDispatchOperationReadyState } from "./dispatch-from-config.prepare-operation.js";
import { runReplyDispatchHook } from "./dispatch-from-config.reply-dispatch-hook.js";
import { createSessionMetadataChangeNotifier } from "./dispatch-from-config.session-metadata.js";
import {
  mirrorDeliveredReplyToTranscript,
  sendReplyWithTranscriptMirror,
  transcriptMirrorForDeliveredPayload,
} from "./dispatch-from-config.transcript.js";
import type { NormalizeReplySkipReason } from "./normalize-reply.js";
import {
  resolveRoutedReplyDeliveryOutcome,
  shouldRetryReplyDispatch,
} from "./reply-dispatch-outcome.js";
import {
  attachReplyDispatchUndeliveredFallback,
  prepareReplyPayloadForDispatcher,
  type ReplyDispatchDeliveryOutcome,
} from "./reply-dispatcher.js";
import type { ReplyDispatchOperation } from "./reply-dispatcher.types.js";
import {
  createSessionWriterDeliveryPreparation,
  isDispatchFinalReplySessionWriterAuthorized,
} from "./session-writer-delivery-authority.js";

export async function chooseDispatchRoute(state: PrepareDispatchOperationReadyState) {
  const {
    acpDispatchSessionKey,
    attachSourceReplyDeliveryMode,
    cfg,
    commitInboundDedupeIfClaimed,
    completeDispatchReplyOperation,
    ctx,
    deliveryChannel,
    dispatcher,
    getPreDispatchAbortSignal,
    hookRunner,
    markIdle,
    markInboundDedupeReplayUnsafe,
    params,
    recordProcessed,
    replyContextAccountId,
    replyRoute,
    resolvePreparedTranscriptBinding,
    routeReplyChannel,
    routeReplyThreadId,
    routeReplyTo,
    runWithDispatchLifecycleAdmission,
    sendPayloadAsync,
    sessionAgentId,
    sessionKey,
    sessionStoreEntry,
    sessionTtsAuto,
    shouldEmitVerboseProgressAsync,
    shouldRouteToOriginating,
    traceReplyPhase,
    trackDispatchLifecycleWork,
    turnLedger,
  } = state;
  const { replyOptions } = params;
  const shouldSuppressProgressDelivery = async () =>
    state.sendPolicyDenied ||
    (state.suppressDelivery && !(await shouldDeliverVerboseProgressDespiteSourceSuppression()));
  const shouldSendToolSummaries = () =>
    replyOptions?.suppressToolProgressMessages !== true && state.shouldEmitVerboseProgress();
  const shouldSendToolSummariesAsync = async () =>
    replyOptions?.suppressToolProgressMessages !== true && (await shouldEmitVerboseProgressAsync());
  const { notifySessionMetadataChanges, routeState } = createSessionMetadataChangeNotifier(
    params.onSessionMetadataChanges,
  );
  const allowsVerboseProgressDespiteSourceSuppression = () =>
    state.suppressAutomaticSourceDelivery &&
    state.sourceReplyDeliveryMode === "message_tool_only" &&
    ctx.InboundEventKind !== "room_event" &&
    !state.sendPolicyDenied;
  const shouldDeliverVerboseProgressDespiteSourceSuppression = async () =>
    allowsVerboseProgressDespiteSourceSuppression() && (await shouldSendToolSummariesAsync());
  const shouldSuppressProgressDeliverySync = () =>
    state.sendPolicyDenied ||
    (state.suppressDelivery &&
      !(allowsVerboseProgressDespiteSourceSuppression() && shouldSendToolSummaries()));
  const shouldDeliverForcedToolProgressDespiteSourceSuppression = () =>
    allowsVerboseProgressDespiteSourceSuppression() &&
    replyOptions?.forceToolResultProgress === true;
  let finalReplyDeliveryStarted = false;
  const prepareSessionWriterDelivery = createSessionWriterDeliveryPreparation({
    storePath: sessionStoreEntry.storePath,
    retain: (release) => registerReplyDispatcherSettledTask(dispatcher, release),
  });
  const isSessionWriterDeliveryAuthorized = (payload: ReplyPayload) =>
    isDispatchFinalReplySessionWriterAuthorized(payload, sessionKey);
  const shouldSuppressLateTextOnlyToolProgress = (payload: ReplyPayload) =>
    finalReplyDeliveryStarted && !requiresDurableToolResultDelivery(payload);
  const { flushPendingCommentaryProgress, noteCommentaryProgress } =
    createDispatchCommentaryProgress({
      shouldSendToolSummaries: shouldSendToolSummariesAsync,
      shouldSuppressDelivery: shouldSuppressProgressDelivery,
      isAborted: () => state.isDispatchOperationAborted(),
      isFinalDeliveryStarted: () => finalReplyDeliveryStarted,
      assertCurrent: () => state.assertProgressCurrent(),
      send: shouldRouteToOriginating
        ? sendPayloadAsync
        : (payload) => {
            markInboundDedupeReplayUnsafe();
            turnLedger.sendQueued("tool", payload);
          },
    });
  const shouldSuppressMessageToolOnlyTextErrorProgress = async (payload: ReplyPayload) => {
    if (
      state.sourceReplyDeliveryMode !== "message_tool_only" ||
      (await state.shouldEmitFullVerboseProgressAsync()) ||
      payload.isError !== true
    ) {
      return false;
    }
    const reply = resolveSendableOutboundReplyParts(payload);
    return !reply.hasMedia && !hasExecApprovalPayload(payload);
  };
  const captionedFinalTtsContext = {
    cfg,
    preparedTtsPreferences: state.preparedTtsPreferences,
    ttsAuto: sessionTtsAuto,
    agentId: sessionAgentId,
    channelId: deliveryChannel,
    accountId: replyRoute.accountId,
    inboundAudio: state.inboundAudio,
  };
  const deferFinalTtsText = await shouldDeferFinalTtsText(captionedFinalTtsContext);
  let commandReplyIndex = 0;
  const commandBlockMirror = (payload: ReplyPayload) => {
    const metadata = getReplyPayloadMetadata(payload);
    const commandText = normalizeOptionalString(resolveCommandContextText(ctx));
    const commandId = scopeCommandTranscriptId(
      normalizeOptionalString(state.messageIdForHook),
      state.hookState.inboundClaimContext,
    );
    if (
      ctx.CommandInterpretationSuppressed ||
      !commandText?.startsWith("/") ||
      !commandId ||
      Boolean(metadata?.inlineCommandReply || metadata?.assistantTranscriptOwned) ||
      metadata?.assistantMessageIndex !== undefined
    ) {
      return undefined;
    }
    const targetKey = acpDispatchSessionKey ?? sessionStoreEntry.sessionKey ?? sessionKey;
    if (!targetKey) {
      return undefined;
    }
    const binding = resolvePreparedTranscriptBinding(targetKey);
    return transcriptMirrorForDeliveredPayload(
      {
        sessionKey: targetKey,
        agentId: sessionAgentId,
        expectedSessionId: binding?.sessionId,
        storePath: binding?.storePath ?? sessionStoreEntry.storePath,
        ...commandTranscriptMirror(state, commandText, commandId),
        preferText: true,
        idempotencyKey: `command-block:${commandId}:${++commandReplyIndex}`,
        deliveryMirror: { kind: "channel-final", sourceMessageId: commandId },
      },
      payload,
    );
  };
  type BlockDelivery = { outcome: ReplyDispatchDeliveryOutcome; pending?: boolean };
  const blockDeliveryOutcomes = new Map<string, Array<Promise<BlockDelivery>>>();
  const recordBlockOutcome = (payload: ReplyPayload, outcome: Promise<BlockDelivery>) => {
    setBlockReplyDelivery(outcome, payload);
    if (getReplyPayloadMetadata(payload)?.independentDeliveryIntentId !== undefined) {
      return;
    }
    const key = createBlockReplyContentKey(payload);
    const outcomes = blockDeliveryOutcomes.get(key) ?? [];
    outcomes.push(outcome);
    blockDeliveryOutcomes.set(key, outcomes);
  };
  const sendTrackedBlockReply = (operation: ReplyDispatchOperation) => {
    const payload = operation.kind === "prepared" ? operation.plan.payload : operation.payload;
    const delivery = sendReplyWithTranscriptMirror({
      dispatcher,
      cfg,
      metadata: commandBlockMirror(payload),
      payload,
      kind: "block",
      send: () =>
        operation.kind === "prepared"
          ? turnLedger.sendPreparedQueued("block", operation.plan)
          : turnLedger.sendQueued("block", payload),
    });
    recordBlockOutcome(
      payload,
      delivery.queued
        ? (delivery.outcome?.then((outcome) => ({
            outcome,
            pending: delivery.hasPendingDelivery?.(),
          })) ?? Promise.resolve({ outcome: "failed-deliver" }))
        : Promise.resolve({ outcome: "cancelled" }),
    );
    return delivery;
  };
  const recordRoutedBlockReplyDelivery = (
    payload: ReplyPayload,
    result: Awaited<ReturnType<typeof sendPayloadAsync>>,
  ): ReplyDispatchDeliveryOutcome | undefined => {
    if (!result) {
      recordBlockOutcome(payload, Promise.resolve({ outcome: "cancelled" }));
      return undefined;
    }
    const outcome = resolveRoutedReplyDeliveryOutcome(result);
    if (outcome === "delivered") {
      const metadata = commandBlockMirror(payload);
      if (metadata) {
        registerReplyDispatcherSettledTask(dispatcher, () =>
          mirrorDeliveredReplyToTranscript({ metadata, cfg }),
        );
      }
    }
    recordBlockOutcome(
      payload,
      Promise.resolve({
        outcome,
        pending: result.queueCustody === "held" || result.ambiguous === true,
      }),
    );
    return outcome;
  };
  const getBlockReplyOutcome = async (
    candidates: readonly ReplyPayload[],
    abortSignal?: AbortSignal,
  ): Promise<{ delivery: BlockDelivery; key: string } | undefined> => {
    if (abortSignal?.aborted) {
      return undefined;
    }
    const seenKeys = new Set<string>();
    for (const candidate of candidates) {
      const key = createBlockReplyContentKey(candidate);
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      const outcomes = blockDeliveryOutcomes.get(key);
      if (!outcomes) {
        continue;
      }
      const settled = await runWithDispatchAbortSignal(abortSignal, () => Promise.all(outcomes));
      const delivery =
        settled.find(({ outcome }) => outcome === "delivered") ??
        settled.find(({ outcome, pending }) => pending || !shouldRetryReplyDispatch(outcome)) ??
        settled[0];
      if (delivery) {
        return { delivery, key };
      }
    }
    return undefined;
  };
  const sendFinalPayload = async (
    inputPayload: ReplyPayload,
    options: {
      abortSignal?: AbortSignal | false;
      deliveryId?: string;
      deferredTtsText?: string;
      skipTts?: boolean;
      suppressSpeechFallback?: boolean;
    } = {},
  ): Promise<{
    blockDeliveryOutcome?: ReplyDispatchDeliveryOutcome;
    pendingBlock?: boolean;
    queuedFinal: boolean;
    routedFinalCount: number;
    suppressionReason?: NormalizeReplySkipReason;
    dispatcherOutcome?: Promise<ReplyDispatchDeliveryOutcome>;
    routedOutcome?: ReplyDispatchDeliveryOutcome;
  }> => {
    const abortSignal =
      options.abortSignal === false
        ? undefined
        : (options.abortSignal ?? state.getDispatchAbortSignal());
    const throwIfFinalDeliveryAborted = () => {
      if (abortSignal?.aborted) {
        throw new DispatchReplyOperationAbortedError();
      }
    };
    throwIfFinalDeliveryAborted();
    await flushPendingCommentaryProgress();
    throwIfFinalDeliveryAborted();
    const preparation = prepareReplyPayloadForDispatcher(dispatcher, "final", inputPayload);
    if (preparation.kind === "suppress") {
      await suppressPendingFinalDelivery(inputPayload);
      return {
        queuedFinal: false,
        routedFinalCount: 0,
        suppressionReason: preparation.reason,
      };
    }
    const payload = renderPostCompactionModelFailurePayload(preparation.payload);
    const payloadMetadata = getReplyPayloadMetadata(payload);
    const expectedWriterRunId = normalizeOptionalString(replyOptions?.runId);
    const expectedLifecycleRevision = sessionStoreEntry.entry?.lifecycleRevision;
    const transcriptWriterMetadata = (
      binding: ReturnType<typeof resolvePreparedTranscriptBinding>,
    ) => ({
      ...(binding ? { expectedSessionId: binding.sessionId } : {}),
      ...(expectedLifecycleRevision !== undefined ? { expectedLifecycleRevision } : {}),
      ...(expectedWriterRunId ? { expectedWriterRunId } : {}),
      storePath: binding?.storePath ?? sessionStoreEntry.storePath,
    });
    const sourceReplySessionBinding = resolvePreparedTranscriptBinding(
      payloadMetadata?.sourceReplyTranscriptMirror?.sessionKey,
    );
    let sourceReplyTranscriptMirror: Parameters<
      typeof mirrorDeliveredReplyToTranscript
    >[0]["metadata"] = payloadMetadata?.sourceReplyTranscriptMirror
      ? {
          ...payloadMetadata.sourceReplyTranscriptMirror,
          ...transcriptWriterMetadata(sourceReplySessionBinding),
        }
      : undefined;
    const hasTranscriptOwner =
      payloadMetadata?.assistantMessageIndex !== undefined ||
      Boolean(payloadMetadata?.inlineCommandReply || payloadMetadata?.assistantTranscriptOwned);
    const hasVisibleFinalContent = hasOutboundReplyContent(payload, { trimText: true });
    if (hasVisibleFinalContent) {
      markInboundDedupeReplayUnsafe();
      finalReplyDeliveryStarted = true;
    }
    const shouldAttachDeferredText = deferFinalTtsText && isReplyPayloadTerminalContent(payload);
    const splitFinalPayloadText =
      shouldAttachDeferredText && typeof payload.text === "string"
        ? splitReplyPayloadResponsePrefix(payload, payload.text)
        : undefined;
    const deferredResponsePrefix =
      splitFinalPayloadText?.prefix ??
      (shouldAttachDeferredText ? getReplyPayloadMetadata(payload)?.responsePrefix : undefined);
    const mergedDeferredBody = shouldAttachDeferredText
      ? mergeDeferredFinalText(
          options.deferredTtsText ?? "",
          splitFinalPayloadText ? splitFinalPayloadText.body : payload.text,
        )
      : undefined;
    const deferredRawText = shouldAttachDeferredText
      ? mergedDeferredBody
        ? deferredResponsePrefix
          ? `${deferredResponsePrefix}${mergedDeferredBody}`
          : mergedDeferredBody
        : ""
      : undefined;
    const ttsInputPayload = shouldAttachDeferredText
      ? copyReplyPayloadMetadata(payload, {
          ...payload,
          text: deferredRawText,
        })
      : payload;
    const deferredVisibleBody = shouldAttachDeferredText
      ? trimTextPreservingCode(cleanDeferredFinalText(mergedDeferredBody), "both")
      : undefined;
    const deferredVisibleText = shouldAttachDeferredText
      ? deferredVisibleBody
        ? deferredResponsePrefix
          ? `${deferredResponsePrefix}${deferredVisibleBody}`
          : deferredVisibleBody
        : ""
      : undefined;
    let appliedTtsPayload = payload;
    let ttsSettled = false;
    if (!options.skipTts && payload.isReasoning !== true && payload.isCommentary !== true) {
      try {
        appliedTtsPayload = await state.maybeApplyTtsWithFinalizationLease(
          ttsInputPayload,
          "final",
        );
        ttsSettled = true;
      } catch (error) {
        if (!shouldAttachDeferredText) {
          throw error;
        }
        logVerbose(`dispatch-from-config: final TTS failed: ${formatErrorMessage(error)}`);
      }
    }
    const settledCaptionText =
      deferredVisibleText ||
      (ttsSettled && appliedTtsPayload.text?.trim() ? appliedTtsPayload.text : undefined);
    const ttsPayload = shouldAttachDeferredText
      ? copyReplyPayloadMetadata(appliedTtsPayload, {
          ...appliedTtsPayload,
          text: settledCaptionText,
        })
      : appliedTtsPayload;
    throwIfFinalDeliveryAborted();
    if (
      options.suppressSpeechFallback &&
      getReplyPayloadMetadata(ttsPayload)?.ttsTextFallback === true &&
      !ttsPayload.mediaUrl &&
      !ttsPayload.mediaUrls?.length
    ) {
      await suppressPendingFinalDelivery(payload);
      return { queuedFinal: false, routedFinalCount: 0 };
    }
    let normalizedPayload: ReplyPayload;
    try {
      normalizedPayload = await state.normalizeReplyMediaPayload(ttsPayload);
    } catch (error) {
      if (!shouldAttachDeferredText || !settledCaptionText) {
        throw error;
      }
      logVerbose(`dispatch-from-config: media normalization failed: ${formatErrorMessage(error)}`);
      normalizedPayload = buildCaptionedFinalTextFallback(ttsPayload);
    }
    throwIfFinalDeliveryAborted();
    const preRecoveryPayload = normalizedPayload;
    const preRecoveryKey = createBlockReplyContentKey(preRecoveryPayload);
    const sourceRecovery = getReplyPayloadMetadata(payload)?.blockReplySources;
    let block: BlockDelivery | undefined;
    let matchedBlockKey: string | undefined;
    if (sourceRecovery) {
      const recovery = await runWithDispatchAbortSignal(abortSignal, () =>
        recoverBlockReplySources(normalizedPayload, sourceRecovery),
      );
      normalizedPayload = recovery.payload;
      block = recovery.delivery;
      if (block) {
        const matched = await getBlockReplyOutcome(
          [preRecoveryPayload, normalizedPayload],
          abortSignal,
        );
        if (
          matched &&
          (matched.delivery.pending || !shouldRetryReplyDispatch(matched.delivery.outcome))
        ) {
          matchedBlockKey = matched.key;
        }
      }
    } else {
      const matched = await getBlockReplyOutcome(
        [
          preRecoveryPayload,
          payload,
          ...(preRecoveryPayload.text !== payload.text
            ? [{ ...payload, text: preRecoveryPayload.text }]
            : []),
        ],
        abortSignal,
      );
      block = matched?.delivery;
      matchedBlockKey = matched?.key;
    }
    throwIfFinalDeliveryAborted();
    const blockDeliveryOutcome = block?.outcome;
    const pendingBlock = block?.pending && blockDeliveryOutcome !== "delivered";
    if (blockDeliveryOutcome && (pendingBlock || !shouldRetryReplyDispatch(blockDeliveryOutcome))) {
      if (
        blockDeliveryOutcome === "channel-transform" ||
        (blockDeliveryOutcome === "failed-deliver" && !pendingBlock && !sourceRecovery) ||
        (matchedBlockKey !== undefined &&
          (matchedBlockKey === preRecoveryKey ||
            matchedBlockKey === createBlockReplyContentKey(normalizedPayload))) ||
        (matchedBlockKey === undefined &&
          createBlockReplyContentKey(normalizedPayload) === createBlockReplyContentKey(payload))
      ) {
        return { blockDeliveryOutcome, pendingBlock, queuedFinal: false, routedFinalCount: 0 };
      }
      normalizedPayload = copyReplyPayloadMetadata(normalizedPayload, {
        ...normalizedPayload,
        text: undefined,
      });
      if (pendingBlock) {
        await suppressPendingFinalDelivery(payload);
      }
      if (pendingBlock || sourceRecovery) {
        setReplyPayloadMetadata(normalizedPayload, { pendingFinalDeliveryCompletion: undefined });
        sourceReplyTranscriptMirror = sourceReplyTranscriptMirror
          ? transcriptMirrorForDeliveredPayload(sourceReplyTranscriptMirror, normalizedPayload)
          : undefined;
      }
      if (!hasOutboundReplyContent(normalizedPayload, { trimText: true })) {
        return { blockDeliveryOutcome, pendingBlock, queuedFinal: false, routedFinalCount: 0 };
      }
    }
    await prepareSessionWriterDelivery(normalizedPayload);
    const transcriptMirrorSessionKey =
      acpDispatchSessionKey ?? sessionStoreEntry.sessionKey ?? sessionKey;
    const transcriptMirrorSourceId =
      normalizeOptionalString(state.messageIdForHook) ??
      normalizeOptionalString(replyOptions?.runId);
    const transcriptMirrorSessionBinding = resolvePreparedTranscriptBinding(
      transcriptMirrorSessionKey,
    );
    const commandText = ctx.CommandInterpretationSuppressed
      ? undefined
      : normalizeOptionalString(resolveCommandContextText(ctx));
    const isCommandReply = !hasTranscriptOwner && commandText?.startsWith("/");
    const commandId = isCommandReply
      ? scopeCommandTranscriptId(transcriptMirrorSourceId, state.hookState.inboundClaimContext)
      : undefined;
    const transcriptMirror =
      sourceReplyTranscriptMirror ??
      ((state.normalizedCurrentSurface === "slack" || isCommandReply) &&
      hasVisibleFinalContent &&
      transcriptMirrorSessionKey
        ? transcriptMirrorForDeliveredPayload(
            {
              sessionKey: transcriptMirrorSessionKey,
              agentId: sessionAgentId,
              ...transcriptWriterMetadata(transcriptMirrorSessionBinding),
              preferText: true,
              ...(isCommandReply && commandText && commandId
                ? commandTranscriptMirror(state, commandText, commandId)
                : {}),
              ...(hasTranscriptOwner ? { transcriptOwner: true } : {}),
              idempotencyKey: transcriptMirrorSourceId
                ? `channel-final:${commandId ?? transcriptMirrorSourceId}:${options.deliveryId ?? "single"}`
                : undefined,
              deliveryMirror: {
                kind: "channel-final",
                ...(transcriptMirrorSourceId ? { sourceMessageId: transcriptMirrorSourceId } : {}),
              },
            },
            normalizedPayload,
          )
        : undefined);
    const routeFinalPayload = (finalPayload: ReplyPayload) =>
      state.routeReplyToOriginating(finalPayload, {
        abortSignal,
        kind: "final",
        ...(hasTranscriptOwner || isCommandReply ? { mirror: false } : {}),
      });
    let result = await routeFinalPayload(normalizedPayload);
    if (result) {
      let routedOutcome = resolveRoutedReplyDeliveryOutcome(result);
      if (!result.ok) {
        logVerbose(
          `dispatch-from-config: route-reply (final) failed: ${result.error ?? "unknown error"}`,
        );
      }
      const fallbackText =
        deferFinalTtsText && normalizedPayload.mediaUrl
          ? normalizeOptionalString(normalizedPayload.text)
          : undefined;
      if (fallbackText && shouldRetryReplyDispatch(routedOutcome)) {
        result =
          (await routeFinalPayload(
            copyReplyPayloadMetadata(normalizedPayload, { text: fallbackText }),
          )) ?? result;
        routedOutcome = resolveRoutedReplyDeliveryOutcome(result);
      }
      if (routedOutcome === "delivered") {
        await mirrorDeliveredReplyToTranscript({
          metadata: isCommandReply ? transcriptMirror : sourceReplyTranscriptMirror,
          cfg,
        });
      }
      return {
        blockDeliveryOutcome: sourceRecovery ? blockDeliveryOutcome : undefined,
        pendingBlock,
        queuedFinal: result.ok,
        routedFinalCount: routedOutcome === "delivered" ? 1 : 0,
        routedOutcome,
        ...(result.reason === "channel_transform"
          ? { suppressionReason: "channel_transform" as const }
          : {}),
      };
    }
    throwIfFinalDeliveryAborted();
    markInboundDedupeReplayUnsafe();
    const { queued: queuedFinal, outcome: dispatcherOutcome } = sendReplyWithTranscriptMirror({
      dispatcher,
      cfg,
      metadata: transcriptMirror,
      payload: normalizedPayload,
      send: (reply) => {
        if (deferFinalTtsText && reply.mediaUrl && reply.text?.trim()) {
          attachReplyDispatchUndeliveredFallback(reply, buildCaptionedFinalTextFallback(reply));
        }
        return turnLedger.sendQueued("final", reply);
      },
    });
    return {
      blockDeliveryOutcome: sourceRecovery ? blockDeliveryOutcome : undefined,
      pendingBlock,
      queuedFinal,
      routedFinalCount: 0,
      ...(queuedFinal && dispatcherOutcome ? { dispatcherOutcome } : {}),
    };
  };

  const restrictedRuntime =
    replyOptions?.operatorAuthority?.participationCeiling ||
    admittedSessionSettingsRestrictRuntime(replyOptions?.admittedSessionSettings);
  let takeover:
    | { payload: ReplyPayload; deliveryId: string; recordProcessed: () => void }
    | undefined;
  if (state.allowInboundHandlers && !restrictedRuntime && hookRunner?.hasHooks("before_dispatch")) {
    const beforeDispatchSessionKey = sessionStoreEntry.routedSessionKey ?? sessionKey;
    const pluginSubagentRequester = createPluginSubagentRequesterContext({
      sessionKey: beforeDispatchSessionKey,
      origin: {
        channel: routeReplyChannel,
        to: routeReplyTo,
        accountId: replyContextAccountId,
        threadId: routeReplyThreadId,
      },
    });
    const beforeDispatchResult = await traceReplyPhase("reply.before_dispatch_hooks", () =>
      runWithDispatchLifecycleAdmission(() =>
        runWithDispatchAbortSignal(
          getPreDispatchAbortSignal(),
          () => {
            const hookContext = state.hookState.hookContext;
            const replyContext = {
              messageId: hookContext.messageId,
              sessionKey: beforeDispatchSessionKey,
              senderId: hookContext.senderId,
              replyToId: hookContext.replyToId,
              replyToIdFull: hookContext.replyToIdFull,
              replyToBody: hookContext.replyToBody,
              replyToSender: hookContext.replyToSender,
              replyToIsQuote: hookContext.replyToIsQuote,
            };
            return hookRunner.runBeforeDispatch(
              {
                ...replyContext,
                content: hookContext.content,
                body: hookContext.bodyForAgent ?? hookContext.body,
                channel: hookContext.channelId,
                isGroup: hookContext.isGroup,
                timestamp: hookContext.timestamp,
              },
              withClaimingHookAdmission(
                {
                  ...replyContext,
                  channelId: hookContext.channelId,
                  accountId: hookContext.accountId,
                  conversationId: state.hookState.inboundClaimContext.conversationId,
                },
                { prepare: state.assertCurrentBindingRoute },
              ),
              pluginSubagentRequester,
            );
          },
          trackDispatchLifecycleWork,
        ),
      ),
    );
    if (beforeDispatchResult?.handled) {
      takeover = {
        payload: { text: beforeDispatchResult.text },
        deliveryId: "before-dispatch",
        recordProcessed: () => recordProcessed("completed", { reason: "before_dispatch_handled" }),
      };
    }
  }

  if (!takeover && state.dispatchKind === "acp" && restrictedRuntime) {
    const error = replyOptions?.operatorAuthority?.participationCeiling
      ? PARTICIPATION_RUNTIME_ERROR
      : "This session's bound runtime cannot enforce its permission or tool policy; use an embedded runtime for this restricted conversation.";
    takeover = {
      payload: { text: error, isError: true },
      deliveryId: "restricted-runtime-takeover",
      recordProcessed: () =>
        state.recordProcessed("error", { reason: "restricted_runtime_takeover", error }),
    };
  }
  takeover ??= await resolveAcpQuestionTakeover(state);
  if (takeover) {
    const { queuedFinal, routedFinalCount } =
      takeover.payload.text && !state.suppressDelivery
        ? await sendFinalPayload(takeover.payload, {
            abortSignal: getPreDispatchAbortSignal(),
            deliveryId: takeover.deliveryId,
          })
        : { queuedFinal: false, routedFinalCount: 0 };
    const counts = dispatcher.getQueuedCounts();
    counts.final += routedFinalCount;
    takeover.recordProcessed();
    markIdle("message_completed");
    commitInboundDedupeIfClaimed();
    completeDispatchReplyOperation();
    return {
      status: "complete" as const,
      result: attachSourceReplyDeliveryMode({ queuedFinal, counts }),
    };
  }

  const acpRefusal = state.dispatchKind === "acp" ? await acquireAcpDispatchTurn(state) : undefined;
  if (acpRefusal) {
    return acpRefusal;
  }
  const replyDispatchTakeover = replyOptions?.operatorAuthority?.participationCeiling
    ? undefined
    : await runReplyDispatchHook(state, {
        shouldSendToolSummaries,
        shouldSendToolSummariesAsync,
      });
  if (replyDispatchTakeover?.handled) {
    commitInboundDedupeIfClaimed();
    completeDispatchReplyOperation();
    return {
      status: "complete" as const,
      result: attachSourceReplyDeliveryMode({
        queuedFinal: replyDispatchTakeover.queuedFinal,
        counts: replyDispatchTakeover.counts,
      }),
    };
  }
  const dispatchRefusal =
    state.dispatchKind === "acp" ? undefined : await acquireDispatchTurn(state);
  if (dispatchRefusal) {
    return dispatchRefusal;
  }
  const nextState = Object.assign(state, {
    shouldSuppressProgressDelivery,
    shouldSuppressProgressDeliverySync,
    shouldSendToolSummaries,
    shouldSendToolSummariesAsync,
    notifySessionMetadataChanges,
    shouldDeliverVerboseProgressDespiteSourceSuppression,
    shouldDeliverForcedToolProgressDespiteSourceSuppression,
    shouldSuppressLateTextOnlyToolProgress,
    flushPendingCommentaryProgress,
    noteCommentaryProgress,
    shouldSuppressMessageToolOnlyTextErrorProgress,
    sendTrackedBlockReply,
    recordRoutedBlockReplyDelivery,
    sendFinalPayload,
    isSessionWriterDeliveryAuthorized,
    deferFinalTtsText,
    routeState,
  });
  return { status: "ready" as const, state: nextState };
}

type ChooseDispatchRouteResult = Awaited<ReturnType<typeof chooseDispatchRoute>>;
export type ChooseDispatchRouteReadyState = Extract<
  ChooseDispatchRouteResult,
  { status: "ready" }
>["state"];
