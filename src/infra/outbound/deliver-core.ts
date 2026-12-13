// Executes normalized outbound payloads against the selected channel transport.
import { randomUUID } from "node:crypto";
import { resolveChunkMode, resolveTextChunkLimit } from "../../auto-reply/chunk.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { payloadRequiresDurablePayloadTransport } from "../../channels/message/capabilities.js";
import { resolveReceiptSourceId } from "../../channels/message/receipt.js";
import { renderPresentationForDelivery } from "../../channels/plugins/outbound/presentation-delivery.js";
import { isChannelPartialDeliveryError } from "../../channels/turn/partial-delivery-error.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { commitConfirmedVisibleMessage } from "../../sessions/confirmed-visible-message.js";
import { getOrCreatePromise } from "../../shared/lazy-promise.js";
import {
  isRetryableDeliveryNotSentError,
  resolveDeliveryNotSentRetryability,
} from "../delivery-recovery.shared.js";
import { diagnosticErrorCategory } from "../diagnostic-error-metadata.js";
import {
  emitInternalDiagnosticEvent as emitDiagnosticEvent,
  type DiagnosticMessageDeliveryKind,
} from "../diagnostic-events.js";
import { formatErrorMessage } from "../errors.js";
import { throwIfAborted } from "./abort.js";
import { createChannelHandler } from "./deliver-channel.js";
import type { ChannelHandler, DeliverOutboundPayloadsCoreParams } from "./deliver-contracts.js";
import { assertOutboundHandoffCurrent } from "./deliver-handoff.js";
import {
  normalizeEmptyPayloadForDelivery,
  stripInternalRuntimeScaffoldingFromPayload,
} from "./deliver-payload-normalize.js";
import {
  buildPayloadSummary,
  deliveryKindForPayload,
  maybeNotifyAfterDeliveredPayload,
  maybePinDeliveredMessage,
  resolveChannelHandlerParams,
} from "./deliver-payload.js";
import {
  OutboundDeliveryError,
  type OutboundDeliveryResult,
  type OutboundPayloadDeliveryKind,
  type OutboundPayloadDeliveryOutcome,
  type OutboundPayloadDeliverySuppressionReason,
} from "./deliver-types.js";
import {
  groupedMediaResults,
  mediaResultsByOutcome,
  type MediaSendResult,
} from "./delivery-media-results.js";
import {
  createDeliveryPlacementEvidenceRecorder,
  isConcreteDeliveryMessageId,
  type DeliveryPlacementEvidence,
} from "./delivery-placement-evidence.js";
import {
  assertStableMediaFanout,
  planOutboundMediaMessageUnits,
  planOutboundTextMessageUnits,
  type OutboundMessageSendOverrides,
} from "./message-plan.js";
import type { NormalizedOutboundPayload } from "./payloads.js";
import {
  acceptedPreparedOutboundEntries,
  preparedOutboundSuppressionOutcomes,
} from "./prepared-batch.js";
import { createReplyToDeliveryPolicy } from "./reply-policy.js";

const log = createSubsystemLogger("outbound/deliver");

function normalizePlatformIds(values: Array<string | undefined>): string[] {
  return values.map((value) => value?.trim()).filter(isConcreteDeliveryMessageId);
}

export async function deliverOutboundPayloadsCore(
  params: DeliverOutboundPayloadsCoreParams,
): Promise<OutboundDeliveryResult[]> {
  const { cfg, channel, to } = params;
  const preparedBatch = params.preparedBatch;
  if (!preparedBatch) {
    throw new Error("Outbound delivery requires a prepared payload batch");
  }
  const accountId = params.accountId;
  const reply = params.reply;
  const deps = params.deps;
  const abortSignal = params.abortSignal;
  const results: OutboundDeliveryResult[] = [];
  const reportedResults = new Map<number, string>();
  let mediaPlacement: ReturnType<typeof createDeliveryPlacementEvidenceRecorder> | undefined;
  let payloadEvidence: {
    placement: ReturnType<typeof createDeliveryPlacementEvidenceRecorder>;
    suppressionReason?: "adapter_returned_no_send" | "adapter_returned_no_identity";
  } = { placement: createDeliveryPlacementEvidenceRecorder(channel) };
  const observePartialReceipt = (
    error: unknown,
    recorder: ReturnType<typeof createDeliveryPlacementEvidenceRecorder>,
  ) => {
    const receipt = isChannelPartialDeliveryError(error) ? error.deliveryResult.receipt : undefined;
    if (receipt) {
      recorder.observe({ channel, messageId: receipt.primaryPlatformMessageId ?? "", receipt });
    }
  };
  const observeDeliveryResult = (delivery: OutboundDeliveryResult): boolean => {
    payloadEvidence.placement.observe(delivery);
    mediaPlacement?.observe(delivery);
    if (resolveReceiptSourceId(delivery) !== undefined) {
      return true;
    }
    // One ambiguous completion prevents the payload from claiming that every
    // transport deliberately declined to send, regardless of callback order.
    payloadEvidence.suppressionReason =
      delivery.outcome === "not_sent"
        ? (payloadEvidence.suppressionReason ?? "adapter_returned_no_send")
        : "adapter_returned_no_identity";
    return false;
  };
  const resultIdentityKey = (delivery: OutboundDeliveryResult): string =>
    JSON.stringify([
      delivery.channel,
      delivery.messageId,
      delivery.target,
      delivery.timestamp,
      delivery.toJid,
      delivery.pollId,
    ]);
  const resultPlatformIds = (
    delivery: OutboundDeliveryResult,
    options?: { receiptOnly?: boolean },
  ): Set<string> =>
    new Set(
      normalizePlatformIds([
        ...(options?.receiptOnly ? [] : [delivery.messageId]),
        delivery.receipt?.primaryPlatformMessageId,
        ...(delivery.receipt?.platformMessageIds ?? []),
        ...(delivery.receipt?.parts ?? []).map((part) => part.platformMessageId),
      ]),
    );
  const recordIdentifiedDeliveryResults = async (
    deliveries: readonly OutboundDeliveryResult[],
    finalResultIsLastReported = false,
  ): Promise<boolean[]> => {
    if (deliveries.length === 0) {
      payloadEvidence.suppressionReason = "adapter_returned_no_identity";
    }
    try {
      const recorded: boolean[] = [];
      const availableReported = finalResultIsLastReported
        ? new Map([...reportedResults].toReversed())
        : reportedResults;
      const takeReported = (
        matches: (resultIndex: number, identityKey: string) => boolean,
      ): number | undefined => {
        for (const [resultIndex, identityKey] of availableReported) {
          if (matches(resultIndex, identityKey)) {
            availableReported.delete(resultIndex);
            return resultIndex;
          }
        }
        return undefined;
      };
      const replacements = new Map<number, OutboundDeliveryResult | null>();
      const appendResults: OutboundDeliveryResult[] = [];
      for (const delivery of deliveries) {
        if (!observeDeliveryResult(delivery)) {
          recorded.push(false);
          continue;
        }
        const receiptPartIds = normalizePlatformIds(
          (delivery.receipt?.parts ?? []).map((part) => part.platformMessageId),
        );
        const receiptIds =
          receiptPartIds.length > 0
            ? receiptPartIds
            : [...resultPlatformIds(delivery, { receiptOnly: true })];
        let reportedIndex: number | undefined;
        for (const receiptId of receiptIds) {
          // One receipt part covers one progress result. Repeated parts preserve
          // aggregate multiplicity, while one constant platform ID cannot erase
          // other successful sends that the final receipt does not aggregate.
          const matchingIndex = takeReported((index) => {
            const result = results[index];
            return result?.channel === delivery.channel && resultPlatformIds(result).has(receiptId);
          });
          if (matchingIndex !== undefined) {
            replacements.set(matchingIndex, null);
            reportedIndex = Math.min(reportedIndex ?? matchingIndex, matchingIndex);
          }
        }
        if (reportedIndex === undefined) {
          const identityKey = resultIdentityKey(delivery);
          reportedIndex = takeReported((_index, reportedKey) => reportedKey === identityKey);
        }
        if (reportedIndex !== undefined) {
          // Replace all progress covered by an aggregate receipt with the final
          // hook-bearing object, avoiding duplicate receipt parts.
          replacements.set(reportedIndex, delivery);
        } else {
          appendResults.push(delivery);
        }
        recorded.push(true);
      }
      if (replacements.size > 0) {
        const reconciled = results.flatMap((result, index) => {
          const replacement = replacements.get(index);
          return replacement === null ? [] : [replacement ?? result];
        });
        results.splice(0, results.length, ...reconciled);
      }
      for (const delivery of appendResults) {
        results.push(delivery);
        await params.onDeliveryResult?.(delivery);
      }
      return recorded;
    } finally {
      // Progress matching is scoped to exactly one adapter invocation. IDs such
      // as LINE's constant "push" value can legitimately repeat later.
      reportedResults.clear();
    }
  };
  const recordIdentifiedDeliveryResult = async (
    delivery: OutboundDeliveryResult,
  ): Promise<boolean> => {
    const [recorded] = await recordIdentifiedDeliveryResults([delivery], true);
    return recorded ?? false;
  };
  const reportIdentifiedDeliveryResult = async (
    delivery: OutboundDeliveryResult,
  ): Promise<void> => {
    if (!observeDeliveryResult(delivery)) {
      return;
    }
    const resultIndex = results.length;
    results.push(delivery);
    reportedResults.set(resultIndex, resultIdentityKey(delivery));
    // Persist concrete platform evidence before pinning, hooks, mirroring, or
    // another send can fail or the process can stop.
    await params.onDeliveryResult?.(delivery);
  };
  let activeSourceIndex: number | undefined;
  let payloadSendStarted: boolean;
  const createHandler = (mediaSources: readonly string[]) =>
    createChannelHandler({
      ...resolveChannelHandlerParams(params, reply, mediaSources),
      cfg,
      channel,
      to,
      deps,
      accountId,
      abortSignal,
      deliveryQueueId: params.deliveryQueueId,
      onPlatformSendStart: async (route) => {
        // Channel handlers can fan one logical payload into multiple sends.
        // Carry its source index without polluting the persisted platform route.
        payloadSendStarted = true;
        await params.onPlatformSendStart?.(route, activeSourceIndex);
      },
      onDirectAdapterHandoff: params.onDirectAdapterHandoff,
      withDirectAdapterHandoff: params.withDirectAdapterHandoff,
      assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
      onPlatformSendDispatch: params.onPlatformSendDispatch,
      onDeliveryResult: reportIdentifiedDeliveryResult,
    });
  const baseHandler = await createHandler([]);
  let preparedTarget = baseHandler.buildTargetRef({ threadId: params.threadId });
  const maybeAdoptTargetFromDelivery = (result: OutboundDeliveryResult): void => {
    if (params.threadId != null || preparedTarget.threadId != null) {
      return;
    }
    const adoptedTarget = baseHandler.adoptTargetFromDelivery?.({ target: preparedTarget, result });
    if (adoptedTarget?.threadId != null) {
      // The adapter owns receipt semantics; core only carries its typed target forward.
      preparedTarget = { ...preparedTarget, threadId: adoptedTarget.threadId };
    }
  };
  const withPreparedTarget = <T extends OutboundMessageSendOverrides>(overrides: T): T =>
    preparedTarget.threadId == null
      ? overrides
      : { ...overrides, threadId: preparedTarget.threadId };
  const adoptSuccessfulResultsSince = (resultIndex: number): void => {
    for (const result of results.slice(resultIndex)) {
      maybeAdoptTargetFromDelivery(result);
    }
  };
  const handlerByMediaSources = new Map<string, Promise<ChannelHandler>>();
  const getDeliveryHandler = (mediaSources: readonly string[]): Promise<ChannelHandler> => {
    if (mediaSources.length === 0) {
      return Promise.resolve(baseHandler);
    }
    const key = JSON.stringify(mediaSources);
    return getOrCreatePromise(handlerByMediaSources, key, () => createHandler(mediaSources));
  };
  const configuredTextLimit = baseHandler.chunker
    ? resolveTextChunkLimit(cfg, channel, accountId, {
        fallbackLimit: baseHandler.textChunkLimit,
      })
    : undefined;
  const textLimit =
    params.formatting?.textLimit ??
    (baseHandler.resolveEffectiveTextChunkLimit
      ? baseHandler.resolveEffectiveTextChunkLimit({
          fallbackLimit: configuredTextLimit,
          formatting: params.formatting,
        })
      : configuredTextLimit);
  const chunkMode = baseHandler.chunker
    ? (params.formatting?.chunkMode ?? resolveChunkMode(cfg, channel, accountId))
    : "length";
  const { resolveCurrentReplyTo, applyReplyToConsumption } = createReplyToDeliveryPolicy({
    reply,
  });

  const sendTextChunks = async (
    sendHandler: ChannelHandler,
    text: string,
    overrides: OutboundMessageSendOverrides,
  ) => {
    const units = planOutboundTextMessageUnits({
      text,
      overrides,
      chunker: sendHandler.chunker,
      chunkerMode: sendHandler.chunkerMode,
      chunkedTextFormatting: sendHandler.chunkedTextFormatting,
      textLimit,
      chunkMode,
      formatting: params.formatting,
      consumeReplyTo: applyReplyToConsumption,
    });
    for (const unit of units) {
      throwIfAborted(abortSignal);
      const resultIndex = results.length;
      await recordIdentifiedDeliveryResult(
        await sendHandler.sendText(unit.text, withPreparedTarget(unit.overrides)),
      );
      adoptSuccessfulResultsSince(resultIndex);
    }
  };
  const acceptedEntries = acceptedPreparedOutboundEntries(preparedBatch);
  const payloadOutcomes: OutboundPayloadDeliveryOutcome[] = [
    ...preparedOutboundSuppressionOutcomes(preparedBatch),
  ];
  for (const outcome of payloadOutcomes) {
    params.onPayloadDeliveryOutcome?.(outcome);
  }
  // Retries of one queued delivery reuse its identity, so history is written once.
  const transcriptDeliveryId =
    params.transcriptDeliveryId ??
    params.deliveryQueueId ??
    params.deliveryIntentId ??
    randomUUID();
  const recordDeliveredPayload = async (
    payload: ReplyPayload,
    payloadSummary: NormalizedOutboundPayload,
    payloadIndex: number,
  ): Promise<void> => {
    // Post-send observers are bookkeeping only. Never turn an identified
    // platform delivery into a retryable failure if an observer misbehaves.
    try {
      params.onDeliveredPayload?.(payloadSummary);
    } catch (error) {
      log.warn("Outbound delivered-payload observer failed after platform send.", {
        channel,
        to,
        error: formatErrorMessage(error),
      });
    }
    await recordConfirmedTranscript({
      params,
      payload,
      payloadIndex,
      deliveryId: transcriptDeliveryId,
      threadId: preparedTarget.threadId,
    });
  };
  // `policyKey` is a diagnostics-only fallback; never use it for hook correlation.
  const diagnosticSessionKey = params.session?.key ?? params.session?.policyKey;
  for (const [deliveryPayloadIndex, preparedEntry] of acceptedEntries.entries()) {
    // A rejected adapter has no final return; never match its progress or
    // suppression disposition to a later logical payload.
    reportedResults.clear();
    mediaPlacement = undefined;
    payloadEvidence = { placement: createDeliveryPlacementEvidenceRecorder(channel) };
    const payloadIndex = preparedEntry.sourceIndex;
    activeSourceIndex = payloadIndex;
    payloadSendStarted = false;
    const payload = preparedEntry.payload;
    const payloadResultStartIndex = results.length;
    let effectivePayload: typeof payload | null | undefined;
    let payloadSummary = buildPayloadSummary(payload);
    const originalMediaCount = preparedEntry.preparedMediaCount;
    let mediaResults: MediaSendResult[] | undefined;
    let textOnly = false;
    let caption: "missing" | "rejected" | undefined;
    let captionRemainder: string | undefined;
    let captionPlacement: DeliveryPlacementEvidence | undefined;
    let effectiveDeliveryKind: OutboundPayloadDeliveryKind | undefined;
    const recordPayloadOutcome = (outcome: OutboundPayloadDeliveryOutcome): void => {
      const recordedOutcome =
        effectiveDeliveryKind && outcome.status !== "suppressed"
          ? { ...outcome, deliveryKind: effectiveDeliveryKind }
          : outcome;
      if (
        mediaResults ||
        textOnly ||
        outcome.status === "failed" ||
        (outcome.status === "suppressed" && outcome.reason === "adapter_returned_no_identity")
      ) {
        mediaResultsByOutcome.set(recordedOutcome, {
          placement: payloadEvidence.placement.snapshot(preparedTarget.threadId),
          media: mediaResults,
          files: payloadSummary.mediaUrls,
          textOnly,
          caption,
          captionRemainder,
          captionPlacement,
        });
      }
      payloadOutcomes.push(recordedOutcome);
      params.onPayloadDeliveryOutcome?.(recordedOutcome);
    };
    const recordSuppressedPayload = (reason: OutboundPayloadDeliverySuppressionReason): void =>
      recordPayloadOutcome({ index: payloadIndex, status: "suppressed", reason });
    let deliveryKind: DiagnosticMessageDeliveryKind = "other";
    let deliveryStartedAt = 0;
    let deliveryPending = false;
    let messageSentEventRecorded = false;
    const recordMessageSentEvent = (
      event: Parameters<NonNullable<typeof params.onMessageSentEvent>>[0],
    ): void => {
      if (messageSentEventRecorded) {
        return;
      }
      messageSentEventRecorded = true;
      params.onMessageSentEvent?.(event, payloadIndex);
    };
    const startDeliveryDiagnostics = (kind: DiagnosticMessageDeliveryKind) => {
      deliveryKind = kind;
      deliveryStartedAt = Date.now();
      deliveryPending = true;
      emitDiagnosticEvent({
        type: "message.delivery.started",
        channel,
        deliveryKind,
        ...(diagnosticSessionKey ? { sessionKey: diagnosticSessionKey } : {}),
      });
    };
    const finishDeliveryDiagnostics = (result: number | { error: unknown }) => {
      if (!deliveryPending) {
        return;
      }
      deliveryPending = false;
      const delivery = {
        channel,
        deliveryKind,
        durationMs: Date.now() - deliveryStartedAt,
        ...(diagnosticSessionKey ? { sessionKey: diagnosticSessionKey } : {}),
      };
      emitDiagnosticEvent(
        typeof result === "number"
          ? { type: "message.delivery.completed", ...delivery, resultCount: result }
          : {
              type: "message.delivery.error",
              ...delivery,
              errorCategory: diagnosticErrorCategory(result.error),
            },
      );
    };
    try {
      throwIfAborted(abortSignal);

      const presentationHandler = await getDeliveryHandler(payloadSummary.mediaUrls);
      const renderedPayload = stripInternalRuntimeScaffoldingFromPayload(
        await renderPresentationForDelivery(presentationHandler, payload),
      );
      const renderedHandler = await getDeliveryHandler(
        buildPayloadSummary(renderedPayload).mediaUrls,
      );
      // Preparation already normalized the post-policy payload. Normalize again
      // only when presentation rendering creates a new transport representation.
      const normalizedEffectivePayload =
        (preparedBatch.channelNormalized !== true || renderedPayload !== payload) &&
        renderedHandler.normalizePayload
          ? renderedHandler.normalizePayload(renderedPayload)
          : renderedPayload;
      effectivePayload = normalizedEffectivePayload
        ? normalizeEmptyPayloadForDelivery(
            stripInternalRuntimeScaffoldingFromPayload(normalizedEffectivePayload),
          )
        : null;
      if (!effectivePayload) {
        recordSuppressedPayload(
          preparedEntry.messageHookChanged
            ? "empty_after_message_sending_hook"
            : preparedEntry.replyHookChanged
              ? "empty_after_reply_payload_sending_hook"
              : "no_visible_payload",
        );
        continue;
      }
      const effectivePayloadSummary = buildPayloadSummary(effectivePayload);
      assertStableMediaFanout(
        params,
        deliveryPayloadIndex,
        originalMediaCount,
        effectivePayloadSummary,
      );
      payloadSummary = effectivePayloadSummary;
      const deliveryHandler = await getDeliveryHandler(payloadSummary.mediaUrls);
      effectiveDeliveryKind = deliveryKindForPayload(effectivePayload, payloadSummary);
      startDeliveryDiagnostics(effectiveDeliveryKind);

      params.onPayload?.(payloadSummary);
      const replyToResolution = resolveCurrentReplyTo(effectivePayload);
      const sendOverrides: OutboundMessageSendOverrides = {
        replyToId: replyToResolution.replyToId,
        replyToIdSource: replyToResolution.source,
        ...(preparedTarget.threadId != null ? { threadId: preparedTarget.threadId } : {}),
        ...(effectivePayload.audioAsVoice === true ? { audioAsVoice: true } : {}),
      };
      const deliveryTarget = () =>
        deliveryHandler.buildTargetRef({ threadId: preparedTarget.threadId });
      const beforeCount = results.length;
      let deliveredPayload: ReplyPayload = effectivePayload;
      let deliveredSummary = payloadSummary;
      let mediaMessageIds: { first?: string; last?: string } | undefined;
      if (
        deliveryHandler.sendPayload &&
        ((deliveryHandler.supportsMediaPayload && payloadSummary.mediaUrls.length > 1) ||
          payloadRequiresDurablePayloadTransport(effectivePayload, {
            sendTextOnlyErrorPayloads: deliveryHandler.sendTextOnlyErrorPayloads,
          }))
      ) {
        const delivery = await deliveryHandler.sendPayload(
          effectivePayload,
          withPreparedTarget(applyReplyToConsumption(sendOverrides)),
        );
        await recordIdentifiedDeliveryResult(delivery);
        adoptSuccessfulResultsSince(beforeCount);
        if (results.length <= beforeCount) {
          finishDeliveryDiagnostics(0);
          recordSuppressedPayload(
            payloadEvidence.suppressionReason ?? "adapter_returned_no_identity",
          );
          continue;
        }
      } else if (payloadSummary.mediaUrls.length === 0) {
        if (deliveryHandler.sendFormattedText) {
          await recordIdentifiedDeliveryResults(
            await deliveryHandler.sendFormattedText(
              payloadSummary.text,
              withPreparedTarget(applyReplyToConsumption(sendOverrides)),
            ),
          );
          adoptSuccessfulResultsSince(beforeCount);
        } else {
          await sendTextChunks(deliveryHandler, payloadSummary.text, sendOverrides);
        }
      } else if (!deliveryHandler.supportsMedia) {
        log.warn(
          "Plugin outbound adapter does not implement sendMedia or sendFormattedMedia; media URLs will be dropped and text fallback will be used",
          {
            channel,
            to,
            mediaCount: payloadSummary.mediaUrls.length,
          },
        );
        const fallbackText = payloadSummary.text.trim();
        if (!fallbackText) {
          throw new Error(
            "Plugin outbound adapter does not implement sendMedia or sendFormattedMedia and no text fallback is available for media payload",
          );
        }
        textOnly = true;
        await sendTextChunks(deliveryHandler, fallbackText, sendOverrides);
        deliveredPayload = { text: fallbackText };
        deliveredSummary = { ...payloadSummary, text: fallbackText, mediaUrls: [] };
      } else {
        // Media observers use final adapter identities, not intermediate progress
        // results that may also remain in the reconciled delivery list.
        mediaMessageIds = {};
        const mediaUnits = planOutboundMediaMessageUnits({
          mediaUrls: payloadSummary.mediaUrls,
          caption: payloadSummary.text,
          overrides: sendOverrides,
          consumeReplyTo: applyReplyToConsumption,
        });
        const sendMedia = deliveryHandler.sendFormattedMedia ?? deliveryHandler.sendMedia;
        if (originalMediaCount === mediaUnits.length) {
          mediaResults = [];
        }
        for (const unit of mediaUnits) {
          throwIfAborted(abortSignal);
          const resultIndex = results.length;
          mediaPlacement = mediaResults
            ? createDeliveryPlacementEvidenceRecorder(channel)
            : undefined;
          let delivery: OutboundDeliveryResult;
          try {
            delivery = await sendMedia(
              unit.caption ?? "",
              unit.mediaUrl,
              withPreparedTarget(unit.overrides),
            );
          } catch (error) {
            if (mediaPlacement && mediaResults) {
              observePartialReceipt(error, mediaPlacement);
              if (
                results.length === resultIndex &&
                resolveDeliveryNotSentRetryability(error) === false
              ) {
                mediaResults.push("rejected");
              } else if (results.length > resultIndex || !isRetryableDeliveryNotSentError(error)) {
                mediaResults.push(mediaPlacement.snapshot(preparedTarget.threadId));
              }
            }
            throw error;
          }
          const recorded = await recordIdentifiedDeliveryResult(delivery);
          adoptSuccessfulResultsSince(resultIndex);
          mediaResults?.push(
            !recorded && delivery.outcome === "not_sent" && results.length === resultIndex
              ? undefined
              : mediaPlacement?.snapshot(preparedTarget.threadId),
          );
          if (recorded) {
            mediaMessageIds.first ??= delivery.messageId;
            mediaMessageIds.last = delivery.messageId;
          }
        }
      }

      const deliveredResults = results.slice(beforeCount);
      // Retained identities prove progress, not that every physical send succeeded.
      // The recorder remembers discarded dispositions across this entire payload.
      const incompleteReason = payloadEvidence.suppressionReason;
      if (deliveredResults.length > 0) {
        recordPayloadOutcome({
          index: payloadIndex,
          status: "sent",
          results: deliveredResults,
          ...(incompleteReason ? { incompleteReason } : {}),
          reportedPlacement: payloadEvidence.placement.snapshot(preparedTarget.threadId),
        });
        // A partially delivered payload cannot prove what the destination showed.
        if (!incompleteReason) {
          await recordDeliveredPayload(deliveredPayload, deliveredSummary, payloadIndex);
        }
      } else {
        recordSuppressedPayload(
          payloadEvidence.suppressionReason ?? "adapter_returned_no_identity",
        );
        if (payloadEvidence.suppressionReason === "adapter_returned_no_send") {
          finishDeliveryDiagnostics(0);
          continue;
        }
      }
      const firstMessageId = mediaMessageIds
        ? mediaMessageIds.first
        : deliveredResults.find((entry) => entry.messageId)?.messageId;
      const lastMessageId = mediaMessageIds
        ? mediaMessageIds.last
        : deliveredResults.at(-1)?.messageId;
      recordMessageSentEvent({
        success: deliveredResults.length > 0,
        content: payloadSummary.hookContent ?? payloadSummary.text,
        messageId: lastMessageId,
      });
      await maybePinDeliveredMessage({
        handler: deliveryHandler,
        payload: effectivePayload,
        target: deliveryTarget(),
        messageId: firstMessageId,
        gatewayClientScopes: params.gatewayClientScopes,
        assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
      });
      await maybeNotifyAfterDeliveredPayload({
        handler: deliveryHandler,
        payload: effectivePayload,
        target: deliveryTarget(),
        results: deliveredResults,
      });
      finishDeliveryDiagnostics(deliveredResults.length);
    } catch (caughtError) {
      let err = caughtError;
      if (!payloadSendStarted) {
        // Rendering and handler preparation cannot have dispatched this payload.
        // Preserve earlier payload evidence when reporting its rejected handoff.
        try {
          assertOutboundHandoffCurrent(params.assertDirectAdapterHandoff);
        } catch (rejection) {
          err = rejection;
        }
      }
      const failedPayloadResults = results.slice(payloadResultStartIndex);
      let acceptedByReceipt = false;
      adoptSuccessfulResultsSince(payloadResultStartIndex);
      if (isChannelPartialDeliveryError(err) && payloadSummary.mediaUrls.length) {
        observePartialReceipt(err, payloadEvidence.placement);
        let failure = err.cause;
        while (isChannelPartialDeliveryError(failure)) {
          failure = failure.cause;
        }
        const permanent = resolveDeliveryNotSentRetryability(failure) === false;
        if (permanent || isRetryableDeliveryNotSentError(failure)) {
          const { receipt, mediaProgress, content } = err.deliveryResult;
          if (content === "") {
            caption = permanent ? "rejected" : "missing";
          }
          if (
            !permanent &&
            content &&
            mediaProgress &&
            mediaProgress.accepted > 0 &&
            mediaProgress.accepted === mediaProgress.attempted &&
            receipt?.parts.some((part) => part.kind === "text") &&
            payloadSummary.text.startsWith(content) &&
            content.length < payloadSummary.text.length
          ) {
            caption = "missing";
            captionRemainder = payloadSummary.text.slice(content.length);
          }
          if (!mediaResults && mediaProgress && receipt?.parts.length) {
            const { accepted, attempted } = mediaProgress;
            if (
              Number.isSafeInteger(accepted) &&
              Number.isSafeInteger(attempted) &&
              accepted > 0 &&
              accepted <= attempted &&
              attempted <= payloadSummary.mediaUrls.length &&
              receipt.parts.every((part) => isConcreteDeliveryMessageId(part.platformMessageId))
            ) {
              if (permanent && accepted === attempted) {
                caption = "rejected";
              } else if (content === "") {
                caption = "missing";
              }
              acceptedByReceipt = true;
              ({ media: mediaResults, captionPlacement } = groupedMediaResults({
                channel,
                receipt,
                progress: failedPayloadResults,
                placement: payloadEvidence.placement.snapshot(preparedTarget.threadId),
                threadId: preparedTarget.threadId,
                accepted,
              }));
              if (permanent) {
                while (mediaResults.length < attempted) {
                  mediaResults.push("rejected");
                }
              }
            }
          }
        }
      }
      if (effectivePayload && failedPayloadResults.length > 0) {
        await maybeNotifyAfterDeliveredPayload({
          handler: await getDeliveryHandler(buildPayloadSummary(effectivePayload).mediaUrls),
          payload: effectivePayload,
          target: baseHandler.buildTargetRef({ threadId: preparedTarget.threadId }),
          results: failedPayloadResults,
        });
      }
      recordPayloadOutcome({
        index: payloadIndex,
        status: "failed",
        error: err,
        // A later pre-send failure cannot erase an earlier chunk's unknown result.
        sentBeforeError:
          acceptedByReceipt ||
          failedPayloadResults.length > 0 ||
          payloadEvidence.suppressionReason === "adapter_returned_no_identity",
        stage: "platform_send",
        results: failedPayloadResults,
      });
      finishDeliveryDiagnostics({ error: err });
      // A completed provider send records success before optional pin/notify
      // bookkeeping. Reaching this fallback first means the logical payload's
      // provider fan-out itself was incomplete, even if an earlier part sent.
      recordMessageSentEvent({
        success: false,
        content: payloadSummary.hookContent ?? payloadSummary.text,
        error: formatErrorMessage(err),
        ...(failedPayloadResults.at(-1)?.messageId
          ? { messageId: failedPayloadResults.at(-1)!.messageId }
          : {}),
      });
      if (!params.bestEffort) {
        throw err instanceof OutboundDeliveryError
          ? err
          : new OutboundDeliveryError(formatErrorMessage(err), {
              cause: err,
              results,
              payloadOutcomes,
              stage: "platform_send",
            });
      }
      params.onError?.(err, payloadSummary);
    }
  }
  return results;
}

// Records one confirmed payload in its destination conversation. Recording is
// bookkeeping after an accepted send: failures become diagnostics, never retries.
async function recordConfirmedTranscript(input: {
  params: DeliverOutboundPayloadsCoreParams;
  payload: ReplyPayload;
  payloadIndex: number;
  deliveryId: string;
  threadId: string | number | null | undefined;
}): Promise<void> {
  const { params } = input;
  // An adapter that moved the send into another thread invalidates the caller's route.
  const threadChanged =
    input.threadId != null &&
    String(input.threadId) !== String(params.transcriptRoute?.threadId ?? params.threadId);
  let diagnostic: string | undefined;
  try {
    const result = await commitConfirmedVisibleMessage({
      config: params.cfg,
      channel: params.channel,
      to: params.to,
      accountId: params.accountId ?? undefined,
      threadId: input.threadId ?? undefined,
      route: threadChanged ? undefined : params.transcriptRoute,
      producer: params.session,
      payload: input.payload,
      deliveryId: input.deliveryId,
      payloadIndex: input.payloadIndex,
      signal: params.abortSignal,
      expectedGeneration: threadChanged ? undefined : params.transcriptExpectedGeneration,
      provenance: params.transcriptProvenance,
      assertCurrent: params.assertTranscriptCurrent,
      assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
      stateDir: params.transcriptStateDir,
    });
    diagnostic = result.ok
      ? result.diagnostics
      : `result was delivered but was not added to the conversation: ${result.reason}`;
  } catch (error) {
    diagnostic = `result was delivered but was not added to the conversation: ${formatErrorMessage(error)}`;
  }
  if (!diagnostic) {
    return;
  }
  log.warn(`Confirmed outbound transcript: ${diagnostic}`, {
    channel: params.channel,
    to: params.to,
  });
  try {
    params.onTranscriptDiagnostic?.(diagnostic);
  } catch {
    // Diagnostics cannot make a confirmed send retryable.
  }
}
