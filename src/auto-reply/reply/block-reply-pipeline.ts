import { clampPositiveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import {
  hasOutboundReplyContent,
  resolveSendableOutboundReplyParts,
} from "openclaw/plugin-sdk/reply-payload";
import { logVerbose } from "../../globals.js";
import { logWarn } from "../../logger.js";
import { runAbortableTimeout } from "../../node-host/with-timeout.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  isReplyPayloadStatusNotice,
  isReplyPayloadTerminalContent,
  readReplyPayloadSourceOccurrence,
  setReplyPayloadMetadata,
  type ReplyPayloadMetadata,
} from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { deliverBlockReply, hasBlockReplyDeliveryCustody } from "./block-reply-delivery.js";
import type { BlockReplySource } from "./block-reply-source.types.js";
import type { BlockStreamingCoalescing } from "./block-streaming.js";
import { resolveReplyDispatchErrorOutcome } from "./reply-dispatch-outcome.js";

export type BlockReplyPipeline = {
  enqueue: (payload: ReplyPayload) => void;
  flush: (options?: { force?: boolean }) => Promise<void>;
  stop: () => void;
  hasBuffered: () => boolean;
  didStream: () => boolean;
  didStreamTerminalReply?: (
    minimumAssistantMessageIndex?: number,
    refusedAssistantMessageIndex?: number,
  ) => boolean;
  isAborted: () => boolean;
  hasSentPayload: (payload: ReplyPayload) => boolean;
  getSourceRecovery?: (payload: ReplyPayload) => readonly BlockReplySource[] | undefined;
  getUnattemptedRemainder?: (payload: ReplyPayload) => string | undefined;
  hasSentExactPayload?: (payload: ReplyPayload) => boolean;
  isFinalPayloadRetryBlocked?: (payload: ReplyPayload) => boolean;
  getSentMediaUrls: () => readonly string[];
  getRetryBlockedMediaUrls?: () => readonly string[];
  hasRetryBlockedTerminalDelivery?: (
    minimumAssistantMessageIndex?: number,
    refusedAssistantMessageIndex?: number,
  ) => boolean;
  hasRetryBlockedDelivery: () => boolean;
};

function createBlockReplyCoalescer(params: {
  config: BlockStreamingCoalescing;
  shouldAbort: () => boolean;
  onFlush: (payload: ReplyPayload) => Promise<void> | void;
}) {
  const { config, shouldAbort, onFlush } = params;
  const { minChars, maxChars, idleMs, joiner } = config;

  let bufferText = "";
  let bufferSource: Pick<
    ReplyPayloadMetadata,
    "blockSourceText" | "blockSourceRange" | "streamedSourceBoundary"
  > = {};
  let bufferedPayload: ReplyPayload | undefined;
  let idleTimer: NodeJS.Timeout | undefined;

  const clearIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  };

  const resetBuffer = () => {
    bufferText = "";
    bufferSource = {};
    bufferedPayload = undefined;
  };

  const scheduleIdleFlush = () => {
    if (idleMs <= 0) {
      return;
    }
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      void flush({ force: false });
    }, idleMs);
  };

  const flush = async (options?: { force?: boolean }) => {
    clearIdleTimer();
    if (shouldAbort()) {
      resetBuffer();
      return;
    }
    if (!bufferText || !bufferedPayload) {
      return;
    }
    if (!options?.force && bufferText.length < minChars) {
      scheduleIdleFlush();
      return;
    }
    const payload = setReplyPayloadMetadata(
      copyReplyPayloadMetadata(bufferedPayload, {
        ...bufferedPayload,
        text: bufferText,
      }),
      bufferSource,
    );
    resetBuffer();
    await onFlush(payload);
  };

  const separatorFor = (text: string) =>
    bufferText.endsWith("\n") || text.startsWith("\n") ? "" : joiner;

  const canMergeBufferedTextWithMedia = (payload: ReplyPayload, text: string) =>
    Boolean(bufferText) &&
    (!text || bufferText.length + separatorFor(text).length + text.length <= maxChars) &&
    bufferedPayload !== undefined &&
    [bufferedPayload, payload].every(
      (part) =>
        !part.audioAsVoice &&
        !part.isReasoning &&
        !part.isCommentary &&
        !isReplyPayloadStatusNotice(part),
    ) &&
    (!payload.replyToId || bufferedPayload.replyToId === payload.replyToId);

  const mergeSource = (text: string, source: typeof bufferSource): typeof bufferSource => ({
    streamedSourceBoundary: bufferText
      ? bufferSource.streamedSourceBoundary
      : source.streamedSourceBoundary,
    blockSourceText:
      bufferSource.blockSourceText !== undefined || source.blockSourceText !== undefined
        ? (bufferSource.blockSourceText ?? bufferText) + (source.blockSourceText ?? text)
        : undefined,
    blockSourceRange:
      bufferSource.blockSourceRange && source.blockSourceRange
        ? [bufferSource.blockSourceRange[0], source.blockSourceRange[1]]
        : (bufferSource.blockSourceRange ?? source.blockSourceRange),
  });

  const mergeBufferedTextWithMedia = (payload: ReplyPayload, text: string): ReplyPayload => {
    const mergedText = text ? `${bufferText}${separatorFor(text)}${text}` : bufferText;
    const mergedSource = mergeSource(text, text ? (getReplyPayloadMetadata(payload) ?? {}) : {});
    const mergedPayload: ReplyPayload = {
      ...bufferedPayload,
      ...payload,
      text: mergedText,
      replyToId: payload.replyToId ?? bufferedPayload?.replyToId,
      replyToCurrent: payload.replyToCurrent || bufferedPayload?.replyToCurrent,
      replyToTag: payload.replyToTag || bufferedPayload?.replyToTag,
    };
    const metadataMergedPayload = copyReplyPayloadMetadata(
      bufferedPayload ?? mergedPayload,
      mergedPayload,
    );
    resetBuffer();
    return setReplyPayloadMetadata(
      copyReplyPayloadMetadata(payload, metadataMergedPayload),
      mergedSource,
    );
  };

  const enqueue = (payload: ReplyPayload) => {
    if (shouldAbort()) {
      return;
    }
    const reply = resolveSendableOutboundReplyParts(payload);
    const text = reply.text;
    const source = {
      blockSourceText: getReplyPayloadMetadata(payload)?.blockSourceText,
      blockSourceRange: getReplyPayloadMetadata(payload)?.blockSourceRange,
      streamedSourceBoundary: getReplyPayloadMetadata(payload)?.streamedSourceBoundary,
    };
    if (reply.hasMedia) {
      if (canMergeBufferedTextWithMedia(payload, text)) {
        void onFlush(mergeBufferedTextWithMedia(payload, text));
        return;
      }
      void flush({ force: true });
      void onFlush(payload);
      return;
    }
    if (!reply.hasText) {
      return;
    }

    const replyToConflict = Boolean(
      payload.replyToId && bufferedPayload?.replyToId !== payload.replyToId,
    );
    const visibilityConflict =
      bufferedPayload &&
      (bufferedPayload.isReasoning !== payload.isReasoning ||
        bufferedPayload.isCommentary !== payload.isCommentary ||
        bufferedPayload.isCompactionNotice !== payload.isCompactionNotice ||
        bufferedPayload.isFallbackNotice !== payload.isFallbackNotice ||
        isReplyPayloadStatusNotice(bufferedPayload) !== isReplyPayloadStatusNotice(payload));
    if (
      bufferText &&
      (replyToConflict ||
        bufferedPayload?.audioAsVoice !== payload.audioAsVoice ||
        visibilityConflict)
    ) {
      void flush({ force: true });
    }

    if (!bufferText) {
      bufferedPayload = payload;
    }

    let nextText = bufferText ? `${bufferText}${separatorFor(text)}${text}` : text;
    const replaceSource = nextText.length > maxChars;
    if (replaceSource) {
      if (bufferText) {
        void flush({ force: true });
        bufferedPayload = payload;
      }
      if (text.length >= maxChars) {
        void onFlush(payload);
        return;
      }
      nextText = text;
    }

    bufferSource = replaceSource ? source : mergeSource(text, source);
    bufferText = nextText;
    if (bufferText.length >= maxChars) {
      void flush({ force: true });
      return;
    }
    scheduleIdleFlush();
  };

  return {
    enqueue,
    flush,
    hasBuffered: () => Boolean(bufferText),
    stop: clearIdleTimer,
  };
}

function createBlockReplyContentIdentity(payload: ReplyPayload) {
  const reply = resolveSendableOutboundReplyParts(payload);
  return {
    text: reply.trimmedText,
    mediaList: reply.mediaUrls,
    presentation: payload.presentation ?? null,
    presentationTextMode: payload.presentationTextMode ?? null,
    interactive: payload.interactive ?? null,
    channelData: payload.channelData ?? null,
    location: payload.location ?? null,
    videoAsNote: payload.videoAsNote === true,
  };
}

function createBlockReplyPayloadKey(payload: ReplyPayload): string {
  return JSON.stringify({
    ...createBlockReplyContentIdentity(payload),
    statusNotice: isReplyPayloadStatusNotice(payload),
    reasoning: payload.isReasoning === true,
    commentary: payload.isCommentary === true,
    assistantMessageIndex: getReplyPayloadMetadata(payload)?.assistantMessageIndex ?? null,
    replyToId: payload.replyToId ?? null,
  });
}

export function createBlockReplyContentKey(payload: ReplyPayload): string {
  return JSON.stringify(createBlockReplyContentIdentity(payload));
}

function createIndexedBlockReplyContentKey(payload: ReplyPayload): string {
  const contentKey = createBlockReplyContentKey(payload);
  const assistantMessageIndex = getReplyPayloadMetadata(payload)?.assistantMessageIndex;
  return assistantMessageIndex === undefined
    ? contentKey
    : `${assistantMessageIndex}:${contentKey}`;
}

export function createBlockReplyPipeline(params: {
  onBlockReply: (
    payload: ReplyPayload,
    options?: { abortSignal?: AbortSignal; timeoutMs?: number },
  ) => Promise<void> | void;
  timeoutMs: number;
  coalescing?: BlockStreamingCoalescing;
  isAudioPayload?: (payload: ReplyPayload) => boolean;
}): BlockReplyPipeline {
  const { onBlockReply, coalescing, isAudioPayload } = params;
  const timeoutMs = clampPositiveTimerTimeoutMs(params.timeoutMs) ?? 0;
  const sentKeys = new Set<string>();
  const sentContentKeys = new Set<string>();
  const sentMediaUrls = new Set<string>();
  const pendingKeys = new Set<string>();
  const seenKeys = new Set<string>();
  const bufferedPayloads: ReplyPayload[] = [];
  let seenAudioAsVoice = false;
  type BlockAttempt = Awaited<ReturnType<typeof deliverBlockReply>> & {
    sourceText: string;
    contentKey: string;
    mediaUrls: readonly string[];
    terminal: boolean;
    messageStart?: number;
    terminalDeliveryConfirmed?: true;
    dispatched?: true;
  };
  const blockAttemptsByMessage = new Map<number | undefined, BlockAttempt[]>();
  let bufferedAssistantMessageIndex: number | undefined;
  let sendChain: Promise<void> = Promise.resolve();
  let aborted = false;
  let didStream = false;

  const hasSeenOrQueuedPayloadKey = (payloadKey: string) =>
    seenKeys.has(payloadKey) || sentKeys.has(payloadKey) || pendingKeys.has(payloadKey);
  const resolveDedupeIdentity = (payload: ReplyPayload, payloadKey: string) => {
    const sourceText = getReplyPayloadMetadata(payload)?.blockSourceText;
    const occurrence = readReplyPayloadSourceOccurrence(payload);
    const occurrenceKey = occurrence ? JSON.stringify(occurrence) : undefined;
    return {
      sourceText,
      occurrenceKey,
      key: occurrenceKey ?? payloadKey,
      unkeyedSource: sourceText !== undefined && occurrenceKey === undefined,
    };
  };

  const flushBufferedAssistantBlock = () => {
    bufferedAssistantMessageIndex = undefined;
    void coalescer?.flush({ force: true });
  };

  const sendPayload = (payload: ReplyPayload, bypassSeenCheck: boolean) => {
    if (aborted) {
      return;
    }
    const payloadKey = createBlockReplyPayloadKey(payload);
    const contentKey = createBlockReplyContentKey(payload);
    const identity = resolveDedupeIdentity(payload, payloadKey);
    if (!bypassSeenCheck && !identity.unkeyedSource) {
      if (seenKeys.has(identity.key)) {
        return;
      }
      seenKeys.add(identity.key);
    }
    if (identity.occurrenceKey) {
      seenKeys.add(payloadKey);
    }
    if (!identity.unkeyedSource && (sentKeys.has(identity.key) || pendingKeys.has(identity.key))) {
      return;
    }
    pendingKeys.add(identity.key);
    const isTerminalContent = isReplyPayloadTerminalContent(payload);
    const reply = resolveSendableOutboundReplyParts(payload);
    const metadata = getReplyPayloadMetadata(payload);
    const attempt: BlockAttempt = {
      outcome: "cancelled",
      sourceText: identity.sourceText ?? reply.trimmedText,
      contentKey,
      mediaUrls: reply.mediaUrls,
      terminal: isTerminalContent && hasOutboundReplyContent(payload, { trimText: true }),
      messageStart: metadata?.assistantMessageStartIndex,
    };
    const index = metadata?.assistantMessageIndex;
    const attempts = blockAttemptsByMessage.get(index) ?? [];
    attempts.push(attempt);
    blockAttemptsByMessage.set(index, attempts);

    let timeoutSignal: AbortSignal | undefined;
    sendChain = sendChain
      .then(async () => {
        if (aborted) {
          return false;
        }
        attempt.dispatched = true;
        attempt.outcome = "failed-deliver";
        attempt.pending = true;
        return await runAbortableTimeout(
          async (signal) => {
            timeoutSignal = signal;
            return await deliverBlockReply(() =>
              onBlockReply(payload, {
                abortSignal: signal,
                timeoutMs,
              }),
            );
          },
          timeoutMs || undefined,
          "block reply delivery",
        );
      })
      .then((delivery) => {
        if (!delivery) {
          return;
        }
        Object.assign(attempt, delivery, { pending: delivery.pending === true });
        const isStatusNotice = isReplyPayloadStatusNotice(payload);
        if (delivery.outcome !== "delivered" || delivery.pending) {
          return;
        }
        if (delivery.source?.complete !== false) {
          sentKeys.add(identity.key);
          if (isTerminalContent) {
            if (attempt.terminal) {
              attempt.terminalDeliveryConfirmed = true;
            }
            sentContentKeys.add(contentKey);
            sentContentKeys.add(createIndexedBlockReplyContentKey(payload));
          }
        }
        for (const mediaUrl of reply.mediaUrls) {
          sentMediaUrls.add(mediaUrl);
        }
        if (!isStatusNotice) {
          didStream = true;
        }
      })
      .catch((err: unknown) => {
        if (timeoutSignal?.aborted) {
          aborted = true;
          logWarn(
            `block reply delivery timed out after ${timeoutMs}ms; skipping remaining block replies to preserve ordering`,
          );
          return;
        }
        attempt.outcome = resolveReplyDispatchErrorOutcome(err);
        attempt.pending = false;
        logVerbose(`block reply delivery failed: ${String(err)}`);
      })
      .finally(() => {
        pendingKeys.delete(identity.key);
      });
  };

  const coalescer = coalescing
    ? createBlockReplyCoalescer({
        config: coalescing,
        shouldAbort: () => aborted,
        onFlush: (payload) => {
          bufferedAssistantMessageIndex = undefined;
          sendPayload(payload, true);
        },
      })
    : null;

  const bufferPayload = (payload: ReplyPayload) => {
    seenAudioAsVoice ||= Boolean(payload.audioAsVoice);
    if (!isAudioPayload?.(payload)) {
      return false;
    }
    const payloadKey = createBlockReplyPayloadKey(payload);
    if (hasSeenOrQueuedPayloadKey(payloadKey)) {
      return true;
    }
    seenKeys.add(payloadKey);
    bufferedPayloads.push(payload);
    return true;
  };

  const flushBuffered = () => {
    for (const payload of bufferedPayloads) {
      const finalPayload = seenAudioAsVoice
        ? copyReplyPayloadMetadata(payload, { ...payload, audioAsVoice: true })
        : payload;
      sendPayload(finalPayload, true);
    }
    bufferedPayloads.length = 0;
  };

  const enqueueCoalescedPayload = (payload: ReplyPayload) => {
    if (!coalescer) {
      return;
    }
    const assistantMessageIndex = getReplyPayloadMetadata(payload)?.assistantMessageIndex;
    if (
      assistantMessageIndex !== undefined &&
      bufferedAssistantMessageIndex !== undefined &&
      assistantMessageIndex !== bufferedAssistantMessageIndex &&
      coalescer.hasBuffered()
    ) {
      flushBufferedAssistantBlock();
    }
    const payloadKey = createBlockReplyPayloadKey(payload);
    const identity = resolveDedupeIdentity(payload, payloadKey);
    if (!identity.unkeyedSource && hasSeenOrQueuedPayloadKey(identity.key)) {
      return;
    }
    if (!identity.unkeyedSource) {
      seenKeys.add(identity.key);
    }
    if (identity.occurrenceKey) {
      seenKeys.add(payloadKey);
    }
    bufferedAssistantMessageIndex = assistantMessageIndex;
    coalescer.enqueue(payload);
  };

  const enqueue = (payload: ReplyPayload) => {
    if (aborted) {
      return;
    }
    if (bufferPayload(payload)) {
      flushBufferedAssistantBlock();
      return;
    }
    flushBuffered();
    const hasNonTextContent = hasOutboundReplyContent(
      { ...payload, text: undefined, mediaUrl: undefined, mediaUrls: undefined },
      { trimText: true },
    );
    if (coalescer && !hasNonTextContent) {
      enqueueCoalescedPayload(payload);
      return;
    }
    void coalescer?.flush({ force: true });
    sendPayload(payload, false);
  };

  const flush = async (options?: { force?: boolean }) => {
    await coalescer?.flush(options);
    bufferedAssistantMessageIndex = undefined;
    flushBuffered();
    await sendChain;
  };

  const matchingTerminalAttempts = function* (payload: ReplyPayload) {
    const index = getReplyPayloadMetadata(payload)?.assistantMessageIndex;
    if (index === undefined) {
      for (const attempts of blockAttemptsByMessage.values()) {
        yield attempts.filter((attempt) => attempt.terminal);
      }
      return;
    }
    const start = blockAttemptsByMessage.get(index)?.[0]?.messageStart ?? index;
    for (let item = index, run: BlockAttempt[] = []; item >= start; item--) {
      const attempts = blockAttemptsByMessage.get(item);
      if (attempts?.length) {
        run = [...attempts.filter((attempt) => attempt.terminal), ...run];
        yield run;
      }
    }
  };
  const normalizeSource = (text: string) => text.replace(/\s+/g, "");
  const combinedSource = (attempts: BlockAttempt[]) =>
    normalizeSource(attempts.map((attempt) => attempt.sourceText).join(""));
  const stripNormalizedPrefix = (text: string, prefix: string): string | undefined => {
    let cursor = 0;
    for (const expected of prefix) {
      while (cursor < text.length && /\s/u.test(text[cursor] ?? "")) {
        cursor += 1;
      }
      if (cursor >= text.length || text[cursor] !== expected) {
        return undefined;
      }
      cursor += 1;
    }
    return text.slice(cursor).replace(/^\s+/u, "");
  };
  const hasAttempt = (
    predicate: (attempt: BlockAttempt) => boolean,
    minimumAssistantMessageIndex?: number,
    refusedAssistantMessageIndex = Infinity,
  ) => {
    for (const [index, attempts] of blockAttemptsByMessage) {
      if (
        (minimumAssistantMessageIndex === undefined ||
          (index ?? 0) >= minimumAssistantMessageIndex) &&
        (index ?? 0) < refusedAssistantMessageIndex &&
        attempts.some(predicate)
      ) {
        return true;
      }
    }
    return false;
  };

  return {
    enqueue,
    flush,
    stop: () => coalescer?.stop(),
    hasBuffered: () => coalescer?.hasBuffered() || bufferedPayloads.length > 0,
    didStream: () => didStream,
    didStreamTerminalReply: (minimumAssistantMessageIndex, refusedAssistantMessageIndex) =>
      hasAttempt(
        (attempt) => attempt.terminalDeliveryConfirmed === true,
        minimumAssistantMessageIndex,
        refusedAssistantMessageIndex,
      ),
    isAborted: () => aborted,
    hasSentExactPayload: (payload) =>
      sentContentKeys.has(createIndexedBlockReplyContentKey(payload)),
    getSourceRecovery: (payload) => {
      const text = normalizeSource(resolveSendableOutboundReplyParts(payload).trimmedText);
      for (const attempts of matchingTerminalAttempts(payload)) {
        if (
          text &&
          combinedSource(attempts) === text &&
          attempts.some((attempt) => attempt.source?.complete === false)
        ) {
          return Array.from(new Set(attempts.flatMap((attempt) => attempt.source ?? [])));
        }
      }
      return undefined;
    },
    isFinalPayloadRetryBlocked: (payload) => {
      const contentKey = createBlockReplyContentKey(payload);
      const reply = resolveSendableOutboundReplyParts(payload);
      const text = normalizeSource(reply.trimmedText);
      const textOnly = !hasOutboundReplyContent({ ...payload, text: undefined });
      for (const attempts of matchingTerminalAttempts(payload)) {
        const blocked = attempts.filter(hasBlockReplyDeliveryCustody);
        const sourcePrefix = combinedSource(attempts);
        if (
          blocked.some((attempt) => attempt.contentKey === contentKey) ||
          (textOnly &&
            blocked.length > 0 &&
            sourcePrefix.length > 0 &&
            text.startsWith(sourcePrefix))
        ) {
          return true;
        }
      }
      return false;
    },
    getUnattemptedRemainder: (payload) => {
      const reply = resolveSendableOutboundReplyParts(payload);
      const text = reply.trimmedText;
      if (!text || hasOutboundReplyContent({ ...payload, text: undefined })) {
        return undefined;
      }
      for (const attempts of matchingTerminalAttempts(payload)) {
        const terminal = attempts.filter((attempt) => attempt.terminal);
        const reached = terminal.findLast((attempt) => attempt.dispatched);
        if (!reached) {
          continue;
        }
        const attemptedPrefix = combinedSource(terminal.slice(0, terminal.indexOf(reached) + 1));
        const attemptedLen = attemptedPrefix.length;
        const remaining = stripNormalizedPrefix(text, attemptedPrefix);
        if (
          attemptedLen > 0 &&
          remaining !== undefined &&
          remaining.replace(/\s+/g, "").length > 0 &&
          remaining !== text
        ) {
          return remaining;
        }
      }
      return undefined;
    },
    hasSentPayload: (payload) => {
      const payloadKey = createIndexedBlockReplyContentKey(payload);
      if (sentContentKeys.has(payloadKey)) {
        return true;
      }
      if (!didStream) {
        return false;
      }
      const reply = resolveSendableOutboundReplyParts(payload);
      if (reply.hasMedia || !reply.trimmedText) {
        return false;
      }
      const sourceText = normalizeSource(reply.trimmedText);
      for (const group of matchingTerminalAttempts(payload)) {
        const attempts = group.filter(
          (attempt) =>
            attempt.outcome === "delivered" &&
            !attempt.pending &&
            attempt.source?.complete !== false,
        );
        if (attempts.length > 0 && combinedSource(attempts) === sourceText) {
          return true;
        }
      }
      return false;
    },
    getSentMediaUrls: () => Array.from(sentMediaUrls),
    hasRetryBlockedDelivery: () => hasAttempt(hasBlockReplyDeliveryCustody),
    hasRetryBlockedTerminalDelivery: (minimumAssistantMessageIndex, refusedAssistantMessageIndex) =>
      hasAttempt(
        (attempt) => attempt.terminal && hasBlockReplyDeliveryCustody(attempt),
        minimumAssistantMessageIndex,
        refusedAssistantMessageIndex,
      ),
    getRetryBlockedMediaUrls: () =>
      Array.from(
        new Set(
          Array.from(blockAttemptsByMessage.values()).flatMap((attempts) =>
            attempts.filter(hasBlockReplyDeliveryCustody).flatMap((attempt) => attempt.mediaUrls),
          ),
        ),
      ),
  };
}
