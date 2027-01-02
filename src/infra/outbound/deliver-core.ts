import { randomUUID } from "node:crypto";
import { resolveChunkMode, resolveTextChunkLimit } from "../../auto-reply/chunk.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { payloadRequiresDurablePayloadTransport } from "../../channels/message/capabilities.js";
import { resolveReceiptSourceId } from "../../channels/message/receipt.js";
import type { MessageReceipt } from "../../channels/message/types.js";
import { renderPresentationForDelivery } from "../../channels/plugins/outbound/presentation-delivery.js";
import { isChannelPartialDeliveryError } from "../../channels/turn/partial-delivery-error.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { commitConfirmedVisibleMessage } from "../../sessions/confirmed-visible-message.js";
import { getOrCreatePromise } from "../../shared/lazy-promise.js";
import { diagnosticErrorCategory } from "../diagnostic-error-metadata.js";
import {
  emitInternalDiagnosticEvent,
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
  OutboundDeliveryQueueStartError,
  type OutboundDeliveryResult,
  type OutboundPayloadDeliveryKind,
  type OutboundPayloadDeliveryOutcome,
  type OutboundPayloadDeliverySuppressionReason,
} from "./deliver-types.js";
import {
  createDeliveryPlacementEvidenceRecorder,
  isConcreteDeliveryMessageId,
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
  let payloadEvidence: {
    placement: ReturnType<typeof createDeliveryPlacementEvidenceRecorder>;
    suppressionReason?: "adapter_returned_no_send" | "adapter_returned_no_identity";
  } = { placement: createDeliveryPlacementEvidenceRecorder(channel) };
  const observeDeliveryResult = (delivery: OutboundDeliveryResult): boolean => {
    payloadEvidence.placement.observe(delivery);
    if (resolveReceiptSourceId(delivery) !== undefined) {
      return true;
    }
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
    await params.onDeliveryResult?.(delivery);
  };
  const settleFailedPayloadResults = async (
    startIndex: number,
    error: unknown,
  ): Promise<OutboundDeliveryResult[]> => {
    const reindexAggregate = (
      failed: OutboundDeliveryResult[],
      aggregate: OutboundDeliveryResult,
    ): OutboundDeliveryResult[] => {
      let nextIndex = 0;
      return failed.map((result) => {
        if (result !== aggregate) {
          nextIndex += result.receipt?.parts.length ?? 0;
          return result;
        }
        return {
          ...result,
          receipt: {
            ...result.receipt!,
            parts: result.receipt!.parts.map((part) =>
              Object.assign({}, part, { index: nextIndex++ }),
            ),
          },
        };
      });
    };
    const definedFields = <T extends object>(value: T | undefined): Partial<T> =>
      Object.fromEntries(
        Object.entries(value ?? {}).filter(([, field]) => field !== undefined),
      ) as Partial<T>;
    const orderedReceiptIds = (
      receipt: MessageReceipt | undefined,
      fallbackIds: readonly (string | undefined)[],
    ): string[] => [
      ...new Set(
        normalizePlatformIds([
          ...(receipt?.parts ?? []).map((part) => part.platformMessageId),
          ...(receipt?.platformMessageIds ?? []),
          receipt?.primaryPlatformMessageId,
          ...fallbackIds,
        ]),
      ),
    ];
    let failed = results.slice(startIndex);
    let unreportedAggregateIndex = -1;
    let mergedAggregate: OutboundDeliveryResult | undefined;
    if (isChannelPartialDeliveryError(error)) {
      const partial = error.deliveryResult;
      const aggregateIds = orderedReceiptIds(partial.receipt, partial.messageIds ?? []);
      if (aggregateIds.length > 0) {
        const aggregateIdSet = new Set(aggregateIds);
        const reportedIds = new Set(failed.flatMap((result) => [...resultPlatformIds(result)]));
        const covered = failed.map((result) =>
          [...resultPlatformIds(result)].some((id) => aggregateIdSet.has(id)),
        );
        const coveredResults = failed.filter((_result, index) => covered[index]);
        const addsIds = aggregateIds.some((id) => !reportedIds.has(id));
        const base = coveredResults[0];
        const progressIds = [
          ...new Set(
            coveredResults.flatMap((result) =>
              orderedReceiptIds(result.receipt, [result.messageId]),
            ),
          ),
        ];
        const mergedIds: string[] = [];
        const addMergedId = (id: string) => {
          if (!mergedIds.includes(id)) {
            mergedIds.push(id);
          }
        };
        for (const id of progressIds) {
          if (!aggregateIdSet.has(id)) {
            addMergedId(id);
            continue;
          }
          for (const aggregateId of aggregateIds) {
            addMergedId(aggregateId);
            if (aggregateId === id) {
              break;
            }
          }
        }
        aggregateIds.forEach(addMergedId);
        const partById = new Map<string, MessageReceipt["parts"][number]>();
        const coveredParts = coveredResults.flatMap((result) => result.receipt?.parts ?? []);
        for (const [parts, override] of [
          [coveredParts, false],
          [partial.receipt?.parts ?? [], true],
        ] as const) {
          for (const part of parts) {
            const id = part.platformMessageId.trim();
            const existing = partById.get(id);
            if (!id || (existing && !override)) {
              continue;
            }
            partById.set(id, {
              ...existing,
              ...definedFields(part),
              platformMessageId: id,
              kind: part.kind === "unknown" && existing ? existing.kind : part.kind,
              index: part.index,
            });
          }
        }
        const coveredReceipts = coveredResults.flatMap((result) => result.receipt ?? []);
        const mergeSources = (
          sources: ReadonlyArray<NonNullable<MessageReceipt["sourceResults"]>[number]>,
        ) => {
          const seenMetaByEvidence = new Map<string, Set<unknown>>();
          return sources.filter((source) => {
            const fields = [
              source.outcome,
              source.channel,
              source.messageId,
              source.target?.kind,
              source.target?.id,
              source.chatId,
              source.channelId,
              source.roomId,
              source.conversationId,
              source.toJid,
              source.pollId,
            ];
            if (
              fields.some((field) => field !== undefined && typeof field !== "string") ||
              (source.target !== undefined && typeof source.target !== "object") ||
              (source.timestamp !== undefined && !Number.isFinite(source.timestamp))
            ) {
              return true;
            }
            const evidence = JSON.stringify([
              ...fields.map((field) => field?.trim() || undefined),
              source.timestamp,
            ]);
            const seenMeta = seenMetaByEvidence.get(evidence) ?? new Set<unknown>();
            seenMetaByEvidence.set(evidence, seenMeta);
            if (seenMeta.has(source.meta)) {
              return false;
            }
            seenMeta.add(source.meta);
            return true;
          });
        };
        const reportedSource = (result: OutboundDeliveryResult) =>
          !result.receipt || result.target || result.toJid
            ? [definedFields({ ...result, receipt: undefined })]
            : [];
        const mergedSources = (key: "sourceResults" | "raw") =>
          mergeSources([
            ...coveredResults.flatMap((result) => [
              ...reportedSource(result),
              ...(result.receipt?.[key] ?? []),
            ]),
            ...(partial.receipt?.[key] ?? []),
          ]);
        const sourceResults = mergedSources("sourceResults");
        const raw = mergedSources("raw");
        const coveredPrimary = coveredReceipts
          .map((receipt) => normalizePlatformIds([receipt.primaryPlatformMessageId])[0])
          .find((id) => id !== undefined && mergedIds.includes(id));
        const partialPrimary = normalizePlatformIds([partial.receipt?.primaryPlatformMessageId])[0];
        const primaryMessageId =
          progressIds.some((id) => !aggregateIdSet.has(id)) && coveredPrimary
            ? coveredPrimary
            : (partialPrimary ?? coveredPrimary ?? mergedIds[0]!);
        const receipt: MessageReceipt = {
          ...Object.assign(
            {},
            ...coveredReceipts.map((coveredReceipt) => definedFields(coveredReceipt)),
            definedFields(partial.receipt),
          ),
          primaryPlatformMessageId: primaryMessageId,
          platformMessageIds: mergedIds,
          parts: mergedIds.map((platformMessageId, index) => ({
            ...(partById.get(platformMessageId) ?? { kind: "unknown" as const }),
            platformMessageId,
            index,
          })),
          ...(partial.receipt?.threadId || partial.threadId
            ? { threadId: partial.receipt?.threadId ?? partial.threadId }
            : {}),
          ...(partial.receipt?.replyToId || partial.replyToId
            ? { replyToId: partial.receipt?.replyToId ?? partial.replyToId }
            : {}),
          sentAt: partial.receipt?.sentAt ?? coveredReceipts[0]?.sentAt ?? Date.now(),
          ...(sourceResults.length > 0 ? { sourceResults } : {}),
          ...(raw.length > 0 ? { raw } : {}),
        };
        const coveredIds = mergedIds.filter((id) => progressIds.includes(id));
        const reportedMessageId = normalizePlatformIds([coveredResults.at(-1)?.messageId]).find(
          (id) => mergedIds.includes(id),
        );
        const aggregateMessageId =
          !addsIds && coveredResults.length === 1
            ? coveredResults[0]!.messageId
            : coveredIds.length > 1 && reportedMessageId === coveredIds.at(-1)
              ? mergedIds.at(-1)!
              : coveredIds.length > 1 && reportedMessageId === coveredIds[0]
                ? mergedIds[0]!
                : (reportedMessageId ?? primaryMessageId);
        const aggregate: OutboundDeliveryResult = {
          channel: base?.channel ?? channel,
          messageId: aggregateMessageId,
          ...(base?.target ? { target: base.target } : {}),
          ...(base?.timestamp !== undefined ? { timestamp: base.timestamp } : {}),
          ...(base?.toJid ? { toJid: base.toJid } : {}),
          ...(base?.pollId ? { pollId: base.pollId } : {}),
          ...(base?.meta ? { meta: base.meta } : {}),
          receipt,
        };
        let inserted = false;
        failed = failed.flatMap((result, index) => {
          if (!covered[index]) {
            return [result];
          }
          if (inserted) {
            return [];
          }
          inserted = true;
          return [aggregate];
        });
        if (!inserted) {
          failed.push(aggregate);
        }
        mergedAggregate = aggregate;
        if (addsIds) {
          unreportedAggregateIndex = failed.indexOf(aggregate);
        }
      }
    }
    if (!mergedAggregate) {
      reportedResults.clear();
      return failed;
    }
    failed = reindexAggregate(failed, mergedAggregate);
    results.splice(startIndex, results.length - startIndex, ...failed);
    reportedResults.clear();
    const settledAggregate =
      unreportedAggregateIndex >= 0 ? failed[unreportedAggregateIndex] : undefined;
    if (settledAggregate && observeDeliveryResult(settledAggregate)) {
      try {
        await params.onDeliveryResult?.(settledAggregate);
      } catch (callbackError) {
        log.warn("Outbound delivery-result observer failed after platform send.", {
          channel,
          to,
          error: formatErrorMessage(callbackError),
        });
      }
    }
    return failed;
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
  const diagnosticSessionKey = params.session?.key ?? params.session?.policyKey;
  for (const [deliveryPayloadIndex, preparedEntry] of acceptedEntries.entries()) {
    reportedResults.clear();
    payloadEvidence = { placement: createDeliveryPlacementEvidenceRecorder(channel) };
    const payloadIndex = preparedEntry.sourceIndex;
    activeSourceIndex = payloadIndex;
    payloadSendStarted = false;
    const payload = preparedEntry.payload;
    const payloadResultStartIndex = results.length;
    let effectivePayload: typeof payload | null | undefined;
    let payloadSummary = buildPayloadSummary(payload);
    const originalMediaCount = preparedEntry.preparedMediaCount;
    let effectiveDeliveryKind: OutboundPayloadDeliveryKind | undefined;
    const recordPayloadOutcome = (outcome: OutboundPayloadDeliveryOutcome): void => {
      const recordedOutcome =
        effectiveDeliveryKind && outcome.status !== "suppressed"
          ? { ...outcome, deliveryKind: effectiveDeliveryKind }
          : outcome;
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
      emitInternalDiagnosticEvent({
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
      emitInternalDiagnosticEvent(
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
        await sendTextChunks(deliveryHandler, fallbackText, sendOverrides);
        deliveredPayload = { text: fallbackText };
        deliveredSummary = { ...payloadSummary, text: fallbackText, mediaUrls: [] };
      } else {
        mediaMessageIds = {};
        const mediaUnits = planOutboundMediaMessageUnits({
          mediaUrls: payloadSummary.mediaUrls,
          caption: payloadSummary.text,
          overrides: sendOverrides,
          consumeReplyTo: applyReplyToConsumption,
        });
        const sendMedia = deliveryHandler.sendFormattedMedia ?? deliveryHandler.sendMedia;
        for (const unit of mediaUnits) {
          throwIfAborted(abortSignal);
          const resultIndex = results.length;
          const delivery = await sendMedia(
            unit.caption ?? "",
            unit.mediaUrl,
            withPreparedTarget(unit.overrides),
          );
          const recorded = await recordIdentifiedDeliveryResult(delivery);
          adoptSuccessfulResultsSince(resultIndex);
          if (recorded) {
            mediaMessageIds.first ??= delivery.messageId;
            mediaMessageIds.last = delivery.messageId;
          }
        }
      }

      const deliveredResults = results.slice(beforeCount);
      const incompleteReason = payloadEvidence.suppressionReason;
      if (deliveredResults.length > 0) {
        recordPayloadOutcome({
          index: payloadIndex,
          status: "sent",
          results: deliveredResults,
          ...(incompleteReason ? { incompleteReason } : {}),
          reportedPlacement: payloadEvidence.placement.snapshot(preparedTarget.threadId),
        });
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
        try {
          assertOutboundHandoffCurrent(params.assertDirectAdapterHandoff);
        } catch (rejection) {
          err = rejection;
        }
      }
      const stage = err instanceof OutboundDeliveryQueueStartError ? "queue" : "platform_send";
      const failedPayloadResults =
        channel === "matrix" &&
        params.queuedDelivery !== true &&
        params.deliveryQueueId === undefined &&
        params.requiredUnknownSendReconciliation !== true
          ? await settleFailedPayloadResults(payloadResultStartIndex, caughtError)
          : results.slice(payloadResultStartIndex);
      adoptSuccessfulResultsSince(payloadResultStartIndex);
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
        sentBeforeError:
          failedPayloadResults.length > 0 ||
          payloadEvidence.suppressionReason === "adapter_returned_no_identity",
        stage,
        results: failedPayloadResults,
      });
      finishDeliveryDiagnostics({ error: err });
      recordMessageSentEvent({
        success: false,
        content: payloadSummary.hookContent ?? payloadSummary.text,
        error: formatErrorMessage(err),
        ...(failedPayloadResults.at(-1)?.messageId
          ? { messageId: failedPayloadResults.at(-1)!.messageId }
          : {}),
      });
      if (stage === "queue" || !params.bestEffort) {
        throw err instanceof OutboundDeliveryError
          ? err
          : new OutboundDeliveryError(formatErrorMessage(err), {
              cause: err,
              results,
              payloadOutcomes,
              stage,
            });
      }
      params.onError?.(err, payloadSummary);
    }
  }
  return results;
}

async function recordConfirmedTranscript(input: {
  params: DeliverOutboundPayloadsCoreParams;
  payload: ReplyPayload;
  payloadIndex: number;
  deliveryId: string;
  threadId: string | number | null | undefined;
}): Promise<void> {
  const { params } = input;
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
      displayOnly: params.transcriptDisplayOnly,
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
  } catch {}
}
