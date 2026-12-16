import { randomUUID } from "node:crypto";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  markReplyPayloadForSourceSuppressionDelivery,
  setReplyPayloadMetadata,
  shouldKeepPayloadDuringSilentTurn,
} from "../auto-reply/reply-payload.js";
import {
  emitAgentEventWithAssistantSourceIfCurrent,
  readAgentAssistantSource,
  type AgentAssistantProjection,
  type AgentAssistantSourceReceipt,
} from "../infra/agent-events.js";
import { plainToolCallPreviewTextFilter } from "../shared/text/assistant-visible-text.js";
import { createTextProjection, trimTextFilter } from "../shared/text/text-projection.js";
import { normalizeTextForComparison } from "./embedded-agent-helpers/messaging-dedupe.js";
import type { BlockReplyPayload } from "./embedded-agent-payloads.js";
import { withAssistantReplySource } from "./embedded-agent-reply-source.js";
import { runBestEffortCallback } from "./embedded-agent-subscribe.callback.js";
import {
  consumePendingAssistantReplyDirectivesIntoReply,
  consumePendingToolMediaIntoReply,
  hasAssistantVisibleReply,
  readPendingToolMediaReply,
  restorePendingToolMediaReply,
} from "./embedded-agent-subscribe.handlers.messages.replies.js";
import type {
  AssistantStreamData,
  EmbeddedAgentSubscribeContext,
} from "./embedded-agent-subscribe.handlers.types.js";
import type { EmbeddedAgentEvent } from "./embedded-agent-subscribe.shared-types.js";
import type { SubscribeEmbeddedAgentSessionParams } from "./embedded-agent-subscribe.types.js";
import type { AgentMessage } from "./runtime/index.js";

type AssistantStreamDelivery = {
  assistantSource?: AgentAssistantSourceReceipt;
  assistantProjection?: AgentAssistantProjection;
  data: AssistantStreamData;
  eventData?: AssistantStreamData;
  emitPartialReply: boolean;
  finalMessage: boolean;
  blockIndex: number;
};

type AssistantStreamScope = {
  delivery?: AssistantStreamDelivery;
  active?: boolean;
  pending?: boolean;
  emitted?: boolean;
  nextPartialReplyAt?: number;
  preview?: ReturnType<typeof createTextProjection>;
};

const isStreamAppend = ({ data, finalMessage }: AssistantStreamDelivery) =>
  !finalMessage && !data.replace && !data.mediaUrls?.length && !data.managedMediaUrls?.length;
const mergeStreamAppend = (previous: AssistantStreamData, next: AssistantStreamData) => ({
  ...next,
  delta: previous.delta + next.delta,
});

type ReplyDeliveryParams = {
  params: SubscribeEmbeddedAgentSessionParams;
  state: EmbeddedAgentSubscribeContext["state"];
  log: EmbeddedAgentSubscribeContext["log"];
};

export function createReplyDelivery({ params, state, log }: ReplyDeliveryParams) {
  const assistantTexts = state.assistantTexts;
  const deferredAssistantScopes: AssistantStreamScope[] = [];
  const lastEmittedCommentaryByItem = new Map<string, { phase: "end" | "update"; text: string }>();
  const pendingBlockReplyTasks = new Set<Promise<void>>();
  const pendingPartialReplyTasks = new Set<Promise<void>>();
  let streamScope: AssistantStreamScope = {};
  const drainPartialReply = (scope: AssistantStreamScope, force = false) => {
    if (
      !scope.delivery ||
      !scope.pending ||
      state.unsubscribed ||
      (scope === streamScope && scope.active)
    ) {
      return;
    }
    const now = Date.now();
    if (
      !force &&
      scope === streamScope &&
      isStreamAppend(scope.delivery) &&
      now < (scope.nextPartialReplyAt ?? 0)
    ) {
      return;
    }
    scope.nextPartialReplyAt = now + 75;
    let data = scope.delivery.data;
    const preview = (scope.preview ??= createTextProjection([
      plainToolCallPreviewTextFilter,
      trimTextFilter("both", { preserveCodeIndentation: true }),
    ]));
    const wasFiltered = preview.source !== preview.text;
    const projected =
      !data.replace && data.text.length === preview.source.length + data.delta.length
        ? preview.append(data.delta, data.text)
        : preview.replace(data.text);
    if (wasFiltered || projected.text !== data.text) {
      data = { ...data, text: projected.text, delta: projected.text, replace: true };
    }
    scope.pending = false;
    scope.active = true;
    const settled = () => {
      if (scope === streamScope) {
        scope.active = false;
        drainPartialReply(scope);
      }
    };
    runBestEffortCallback({
      callback: () => params.onPartialReply?.(data),
      label: "assistant partial reply",
      log,
      pending: pendingPartialReplyTasks,
      onSuccess: settled,
      onError: settled,
    });
  };
  const streamId = randomUUID();
  let messageIndex = -1;
  let assistantItemId = "";
  const raw = { text: "", prefix: "", blockIndex: -1 };
  const display = { ...raw };
  let finalText = "";
  let finalized = false;
  const advanceStream = (
    stream: typeof raw,
    data: AssistantStreamData,
    finalMessage: boolean,
  ): AssistantStreamData | undefined => {
    if (stream.blockIndex !== state.assistantMessageIndex) {
      stream.prefix = stream.text;
      stream.blockIndex = state.assistantMessageIndex;
    }
    const text = finalMessage
      ? data.text
      : stream.prefix && data.text
        ? `${stream.prefix}\n${data.text}`
        : stream.prefix || data.text;
    const replace = finalMessage ? !text.startsWith(stream.text) : data.replace === true;
    const delta = finalMessage
      ? replace
        ? ""
        : text.slice(stream.text.length)
      : stream.prefix && stream.text.length === stream.prefix.length && data.delta
        ? `\n${data.delta}`
        : data.delta;
    const eventData =
      text !== stream.text || data.mediaUrls?.length || data.managedMediaUrls?.length
        ? { ...data, text, delta, replace: replace || undefined, itemId: assistantItemId }
        : undefined;
    stream.text = text;
    return eventData;
  };
  const publishAgentEvent = (
    event: EmbeddedAgentEvent,
    assistantSource: AgentAssistantSourceReceipt | undefined,
    assistantProjection?: AgentAssistantProjection,
  ) => {
    const owned = {
      runId: params.runId,
      lifecycleGeneration: params.lifecycleGeneration,
      ...event,
    };
    const emitted = emitAgentEventWithAssistantSourceIfCurrent(
      owned,
      assistantSource,
      assistantProjection,
    );
    if (!emitted) {
      return;
    }
    if (params.onAgentEvent) {
      runBestEffortCallback({
        label: "assistant agent event",
        log,
        callback: () => params.onAgentEvent?.(event),
      });
    }
  };
  const emitAssistantStreamDataSafely = (scope: AssistantStreamScope) => {
    if (!scope.delivery || scope.emitted || state.unsubscribed) {
      return;
    }
    const delivery = scope.delivery;
    const { eventData } = delivery;
    scope.emitted = true;
    scope.pending ||=
      delivery.emitPartialReply && Boolean(params.onPartialReply) && state.shouldEmitPartialReplies;
    if (eventData?.phase === "commentary") {
      const itemId = eventData.itemId ?? "";
      const progressText = eventData.text.trimEnd();
      const phase = delivery.finalMessage ? "end" : "update";
      const previous = lastEmittedCommentaryByItem.get(itemId);
      if (progressText && (previous?.phase !== phase || previous.text !== progressText)) {
        lastEmittedCommentaryByItem.set(itemId, { phase, text: progressText });
        publishAgentEvent(
          {
            stream: "item",
            data: {
              kind: "preamble",
              title: "Preamble",
              phase,
              progressText,
              ...(itemId ? { itemId } : {}),
            },
          },
          delivery.assistantSource,
          delivery.assistantProjection,
        );
      }
    } else if (eventData) {
      publishAgentEvent(
        { stream: "assistant", data: eventData },
        delivery.assistantSource,
        delivery.assistantProjection,
      );
    }
    drainPartialReply(scope);
  };
  const emitAssistantStreamData: EmbeddedAgentSubscribeContext["emitAssistantStreamData"] = (
    data,
    options,
  ) => {
    if (state.unsubscribed) {
      return;
    }
    const assistantSource = readAgentAssistantSource(state.lastAssistant);
    let eventData: AssistantStreamData | undefined;
    let assistantProjection: AgentAssistantProjection | undefined;
    if (data.phase === "commentary") {
      if (messageIndex === state.assistantMessageStartIndex && display.text !== finalText) {
        display.prefix = display.text = finalText;
        assistantProjection = { itemId: assistantItemId, text: finalText, replace: true };
        for (const scope of [streamScope, ...deferredAssistantScopes]) {
          const delivery = scope.delivery;
          if (
            delivery &&
            delivery.blockIndex >= messageIndex &&
            delivery.data.phase !== "final_answer"
          ) {
            delivery.assistantProjection = assistantProjection;
          }
        }
      }
      eventData = data;
    } else {
      if (messageIndex !== state.assistantMessageStartIndex) {
        messageIndex = state.assistantMessageStartIndex;
        assistantItemId = `${streamId}:${messageIndex}`;
        for (const stream of [raw, display]) {
          stream.prefix = stream.text = "";
          stream.blockIndex = state.assistantMessageIndex;
        }
        finalText = "";
        finalized = false;
      }
      if (!finalized || options?.finalMessage) {
        eventData = advanceStream(raw, data, options?.finalMessage === true);
        const displayData = advanceStream(display, data, options?.finalMessage === true);
        assistantProjection =
          options?.finalMessage || displayData?.replace
            ? {
                itemId: assistantItemId,
                text: display.text,
                replace: displayData?.replace === true,
              }
            : { itemId: assistantItemId, delta: displayData?.delta ?? "", replace: false };
        if (eventData && !eventData.replace) {
          assistantProjection.rawDelta = eventData.delta;
        }
        finalText =
          data.phase === "final_answer"
            ? display.text
            : !displayData?.replace || display.text.startsWith(finalText)
              ? finalText
              : "";
        finalized = options?.finalMessage === true;
      }
      if (options?.finalMessage && state.lastAssistant?.stopReason === "error") {
        const itemId = assistantItemId;
        const text = raw.text;
        const displayText = display.text;
        params.assistantErrorTranscript?.bindStream(state.lastAssistant, (visible) => {
          clearAssistantStream();
          publishAgentEvent(
            {
              stream: "assistant",
              data: { itemId, text: visible ? text : "", delta: "", replace: true },
            },
            assistantSource,
            { itemId, text: visible ? displayText : "", replace: true },
          );
        });
      }
    }
    const delivery = {
      assistantSource,
      assistantProjection,
      data,
      eventData,
      emitPartialReply: options?.emitPartialReply === true,
      finalMessage: options?.finalMessage === true,
      blockIndex: state.assistantMessageIndex,
    };
    if (!eventData && !delivery.emitPartialReply) {
      return;
    }
    const previous = streamScope.delivery;
    const deferred = state.deferBlockReplyDelivery && data.phase !== "commentary";
    const coalesce =
      previous &&
      isStreamAppend(previous) &&
      isStreamAppend(delivery) &&
      previous.blockIndex === delivery.blockIndex &&
      previous.assistantSource === delivery.assistantSource &&
      previous.data.phase === data.phase &&
      previous.data.itemId === data.itemId &&
      previous.emitPartialReply === delivery.emitPartialReply &&
      Boolean(previous.eventData) === Boolean(eventData);
    const scope = coalesce ? streamScope : flushAssistantStream(delivery);
    if (coalesce) {
      if (!scope.emitted || scope.pending) {
        delivery.data = mergeStreamAppend(previous.data, data);
      }
      if (!scope.emitted && previous.eventData && eventData) {
        delivery.eventData = mergeStreamAppend(previous.eventData, eventData);
        if (
          previous.assistantProjection?.rawDelta !== undefined &&
          delivery.assistantProjection?.rawDelta !== undefined
        ) {
          delivery.assistantProjection.rawDelta =
            previous.assistantProjection.rawDelta + delivery.assistantProjection.rawDelta;
        }
        if (
          previous.assistantProjection?.delta !== undefined &&
          delivery.assistantProjection?.delta !== undefined
        ) {
          delivery.assistantProjection = {
            ...delivery.assistantProjection,
            delta: previous.assistantProjection.delta + delivery.assistantProjection.delta,
          };
        }
      }
      scope.delivery = delivery;
      scope.emitted = false;
    }
    if (!deferred) {
      emitAssistantStreamDataSafely(scope);
    }
  };
  const flushAssistantStream = (delivery?: AssistantStreamDelivery) => {
    const previous = streamScope;
    const scope: AssistantStreamScope = { delivery };
    streamScope = scope;
    if (delivery && state.deferBlockReplyDelivery && delivery.data.phase !== "commentary") {
      deferredAssistantScopes.push(scope);
    }
    if (!state.deferBlockReplyDelivery) {
      for (const deferred of deferredAssistantScopes.splice(0)) {
        emitAssistantStreamDataSafely(deferred);
        deferred.delivery = undefined;
      }
    }
    if (!state.deferBlockReplyDelivery || previous.delivery?.data.phase === "commentary") {
      emitAssistantStreamDataSafely(previous);
      drainPartialReply(previous);
      previous.delivery = undefined;
    }
    return scope;
  };
  const clearAssistantStream = () => {
    streamScope.delivery = undefined;
    streamScope = {};
    deferredAssistantScopes.length = 0;
  };
  const noteLastAssistant = (msg: AgentMessage) => {
    if (msg.role === "assistant") {
      state.lastAssistant = msg;
    }
  };
  const deferredToolMediaReplies = new WeakMap<
    BlockReplyPayload,
    { pendingToolMedia: BlockReplyPayload; autoDeliveryMediaUrls: string[] }
  >();
  const emitBlockReplySafely = (
    payload: Parameters<NonNullable<SubscribeEmbeddedAgentSessionParams["onBlockReply"]>>[0],
    options?: {
      pendingToolMedia?: BlockReplyPayload | null;
      autoDeliveryMediaUrls?: string[];
    },
  ): void => {
    if (!params.onBlockReply) {
      return;
    }
    const assistantMessageIndex = getReplyPayloadMetadata(payload)?.assistantMessageIndex;
    runBestEffortCallback({
      callback: () =>
        assistantMessageIndex === undefined
          ? params.onBlockReply?.(payload)
          : params.onBlockReply?.(payload, { assistantMessageIndex }),
      label: "block reply",
      log,
      pending: pendingBlockReplyTasks,
      onSuccess: () => {
        if (!payload.isReasoning && hasAssistantVisibleReply(payload)) {
          state.visibleBlockReplyCount += 1;
          if (options?.pendingToolMedia) {
            state.pendingToolMediaDeliveryFailed = false;
            state.hasToolMediaBlockReply = true;
          }
          for (const url of options?.autoDeliveryMediaUrls ?? []) {
            state.toolAutoDeliveryMediaUrls.delete(url);
          }
        }
      },
      onError: () => {
        if (options?.pendingToolMedia) {
          restorePendingToolMediaReply(state, options.pendingToolMedia);
        }
      },
    });
  };
  const emitBlockReply: EmbeddedAgentSubscribeContext["emitBlockReply"] = (payload, options) => {
    flushAssistantStream();
    const withAssistantDirectives = consumePendingAssistantReplyDirectivesIntoReply(state, payload);
    const pendingToolMedia =
      payload.isReasoning || options?.consumePendingToolMedia === false
        ? null
        : readPendingToolMediaReply(state);
    const withToolMedia =
      options?.consumePendingToolMedia === false
        ? withAssistantDirectives
        : consumePendingToolMediaIntoReply(state, withAssistantDirectives);
    const sentMediaUrls = new Set(state.messagingToolSentMediaUrls.map((url) => url.trim()));
    const autoDeliveryMediaUrls =
      params.sourceReplyDeliveryMode === "message_tool_only"
        ? (pendingToolMedia?.mediaUrls ?? []).filter(
            (url) =>
              state.toolAutoDeliveryMediaUrls.has(url.trim()) && !sentMediaUrls.has(url.trim()),
          )
        : [];
    const pendingAttachments = new Map(
      (pendingToolMedia?.mediaUrls ?? []).map((url, index) => [
        url.trim(),
        pendingToolMedia?.attachments?.[index] ?? {},
      ]),
    );
    const blockPayload: BlockReplyPayload =
      autoDeliveryMediaUrls.length === 0
        ? withToolMedia
        : markReplyPayloadForSourceSuppressionDelivery({
            mediaUrls: autoDeliveryMediaUrls,
            mediaUrl: autoDeliveryMediaUrls[0],
            attachments: autoDeliveryMediaUrls.map(
              (url) => pendingAttachments.get(url.trim()) ?? {},
            ),
            audioAsVoice: pendingToolMedia?.audioAsVoice || undefined,
            trustedLocalMedia: true,
          });
    const assistantTranscriptMediaUrls = Array.from(new Set(payload.mediaUrls ?? []));
    copyReplyPayloadMetadata(payload, blockPayload);
    if (params.silentExpected && !shouldKeepPayloadDuringSilentTurn(blockPayload)) {
      return;
    }
    if (
      assistantTranscriptMediaUrls.length > 0 ||
      getReplyPayloadMetadata(payload)?.assistantMediaFailures?.length
    ) {
      setReplyPayloadMetadata(blockPayload, {
        assistantTranscriptSource: readAgentAssistantSource(state.lastAssistant),
      });
    }
    const sourcePayload = withAssistantReplySource(blockPayload, state.assistantReplyToId);
    const taggedPayload =
      options?.assistantMessageIndex !== undefined
        ? setReplyPayloadMetadata(sourcePayload, {
            assistantMessageIndex: options.assistantMessageIndex,
            assistantMessageStartIndex: state.assistantMessageStartIndex,
            ...(assistantTranscriptMediaUrls.length > 0 ? { assistantTranscriptMediaUrls } : {}),
          })
        : sourcePayload;
    if (blockPayload.text && options?.blockSourceText !== undefined) {
      setReplyPayloadMetadata(taggedPayload, {
        blockSourceText: options.blockSourceText,
        blockSourceRange: options.blockSourceRange,
      });
    }
    if (state.deferBlockReplyDelivery) {
      if (pendingToolMedia) {
        deferredToolMediaReplies.set(taggedPayload, {
          pendingToolMedia,
          autoDeliveryMediaUrls,
        });
      }
      state.deferredBlockReplies.push(taggedPayload);
      return;
    }
    emitBlockReplySafely(taggedPayload, { pendingToolMedia, autoDeliveryMediaUrls });
  };
  const isSuperseded = (index: number | undefined) => {
    if (index === undefined) {
      return false;
    }
    const segment = state.answerSegments.find((candidate) => index <= candidate.messageEnd);
    return index < (segment?.finalMessageStart ?? state.assistantMessageStartIndex);
  };
  const keepsReleasedContent = (payload: BlockReplyPayload) =>
    hasAssistantVisibleReply(
      !payload.isReasoning && isSuperseded(getReplyPayloadMetadata(payload)?.assistantMessageIndex)
        ? { ...payload, text: undefined }
        : payload,
    );
  const holdsEarlierSegmentRelease = () => {
    const segmentEnd = state.answerSegments.at(-1)?.messageEnd;
    return (
      segmentEnd !== undefined &&
      state.deferredBlockReplies.some((payload) => {
        const index = getReplyPayloadMetadata(payload)?.assistantMessageIndex;
        return (
          !payload.isReasoning &&
          index !== undefined &&
          index <= segmentEnd &&
          keepsReleasedContent(payload)
        );
      })
    );
  };
  const releaseDeferredReplies = () => {
    for (const scope of deferredAssistantScopes) {
      const delivery = scope.delivery;
      if (delivery && isSuperseded(delivery.blockIndex)) {
        if (!delivery.data.mediaUrls?.length) {
          scope.delivery = undefined;
        } else {
          delivery.data = { ...delivery.data, text: "", delta: "" };
          if (delivery.eventData) {
            delivery.eventData = { ...delivery.eventData, text: "", delta: "" };
          }
          if (delivery.assistantProjection) {
            delivery.assistantProjection = {
              itemId: delivery.assistantProjection.itemId,
              replace: delivery.assistantProjection.replace,
              text: "",
            };
          }
        }
      }
    }
    const replies = state.deferredBlockReplies.splice(0);
    for (const payload of replies) {
      const index = getReplyPayloadMetadata(payload)?.assistantMessageIndex;
      if (!payload.isReasoning && isSuperseded(index)) {
        payload.text = undefined;
        setReplyPayloadMetadata(payload, { blockSourceText: undefined });
      }
    }
    state.deferBlockReplyDelivery = false;
    flushAssistantStream();
    for (const payload of replies) {
      if (!hasAssistantVisibleReply(payload)) {
        continue;
      }
      const deferredToolMedia = deferredToolMediaReplies.get(payload);
      emitBlockReplySafely(payload, deferredToolMedia);
    }
  };
  const clearDeferredBlockReplies = (options?: {
    keepToolMedia?: boolean;
  }): void | Promise<void> => {
    const replies = state.deferredBlockReplies.splice(0);
    if (!options?.keepToolMedia) {
      return undefined;
    }
    const earlier: BlockReplyPayload[] = [];
    for (const payload of replies.toReversed()) {
      const index = getReplyPayloadMetadata(payload)?.assistantMessageIndex;
      if (
        !payload.isReasoning &&
        index !== undefined &&
        index > (state.answerSegments.at(-1)?.messageEnd ?? -1) &&
        index < state.assistantMessageStartIndex &&
        payload.mediaUrls?.length
      ) {
        payload.text = undefined;
        setReplyPayloadMetadata(payload, { blockSourceText: undefined });
        earlier.unshift(payload);
        continue;
      }
      const deferred = deferredToolMediaReplies.get(payload);
      if (deferred) {
        restorePendingToolMediaReply(state, deferred.pendingToolMedia);
      }
    }
    for (const payload of earlier) {
      emitBlockReplySafely(payload, deferredToolMediaReplies.get(payload));
    }
    if (pendingBlockReplyTasks.size === 0) {
      return undefined;
    }
    return (async () => {
      while (pendingBlockReplyTasks.size > 0) {
        await Promise.allSettled(pendingBlockReplyTasks);
      }
    })();
  };

  const rememberAssistantText = (text: string, normalizedText?: string) => {
    state.lastAssistantTextMessageIndex = state.assistantMessageIndex;
    state.lastAssistantTextContentIndex = state.lastAssistantStreamContentIndex;
    state.lastAssistantTextItemId = state.lastAssistantStreamItemId;
    state.lastAssistantTextTrimmed = text.trimEnd();
    const normalized = normalizedText ?? normalizeTextForComparison(text);
    state.lastAssistantTextNormalized = normalized.length > 0 ? normalized : undefined;
  };

  const shouldSkipAssistantText = (text: string, normalizedText?: string) => {
    if (
      state.lastAssistantTextMessageIndex !== state.assistantMessageIndex ||
      state.lastAssistantTextContentIndex !== state.lastAssistantStreamContentIndex
    ) {
      return false;
    }
    const trimmed = text.trimEnd();
    if (trimmed && trimmed === state.lastAssistantTextTrimmed) {
      return true;
    }
    const normalized = normalizedText ?? normalizeTextForComparison(text);
    return normalized.length > 0 && normalized === state.lastAssistantTextNormalized;
  };

  const pushAssistantText = (text: string, normalizedText?: string) => {
    if (!text || params.silentExpected || shouldSkipAssistantText(text, normalizedText)) {
      return;
    }
    assistantTexts.push(text);
    rememberAssistantText(text, normalizedText);
  };

  const replaceCurrentAssistantText = (text: string) => {
    const count = assistantTexts.length - state.assistantTextBaseline;
    if (!text) {
      assistantTexts.splice(state.assistantTextBaseline, count);
    } else if (count > 0) {
      assistantTexts.splice(state.assistantTextBaseline, count, text);
      rememberAssistantText(text);
    } else {
      pushAssistantText(text);
    }
  };

  const finalizeAssistantTexts: EmbeddedAgentSubscribeContext["finalizeAssistantTexts"] = (
    args,
  ) => {
    const { text, addedDuringMessage, chunkerHasBuffered } = args;

    if (state.hasFlushedPartialText) {
      replaceCurrentAssistantText(text);
      state.hasFlushedPartialText = false;
    } else if (state.includeReasoning && text && !params.onBlockReply) {
      replaceCurrentAssistantText(text);
      state.suppressBlockChunks = true;
    } else if (!addedDuringMessage && text && !chunkerHasBuffered) {
      pushAssistantText(text);
    }

    state.assistantTextBaseline = assistantTexts.length;
  };

  const waitForPendingEvents = async (options?: { includePartialReplies?: boolean }) => {
    const includePartialReplies = options?.includePartialReplies !== false;
    while (true) {
      const eventChain = state.pendingEventChain;
      if (!eventChain && includePartialReplies) {
        drainPartialReply(streamScope, true);
      }
      const partialReplyTasks = includePartialReplies ? [...pendingPartialReplyTasks] : [];
      if (!eventChain && partialReplyTasks.length === 0) {
        return;
      }
      await Promise.allSettled([...(eventChain ? [eventChain] : []), ...partialReplyTasks]);
    }
  };

  return {
    assistantTexts,
    clearAssistantStream,
    clearDeferredBlockReplies,
    holdsEarlierSegmentRelease,
    emitAssistantStreamData,
    emitBlockReply,
    finalizeAssistantTexts,
    flushAssistantStream,
    noteLastAssistant,
    releaseDeferredReplies,
    pendingBlockReplyTasks,
    pushAssistantText,
    replaceCurrentAssistantText,
    shouldSkipAssistantText,
    waitForPendingEvents,
  };
}
