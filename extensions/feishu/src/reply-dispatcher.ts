import { formatReasoningMessage, resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import { logTypingFailure } from "openclaw/plugin-sdk/channel-feedback";
import {
  isChannelPartialDeliveryError,
  type ChannelInboundTurnPlan,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  createChannelMessageReplyPipeline,
  formatChannelProgressDraftLineForEntry,
  resolveChannelPreviewStreamMode,
  resolveChannelStreamingBlockEnabled,
} from "openclaw/plugin-sdk/channel-outbound";
import { toStringifiedError as toFeishuError } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveOutboundMediaAccessForConfig } from "openclaw/plugin-sdk/outbound-media";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import {
  getReplyPayloadTtsSupplement,
  resolveSendableOutboundReplyParts,
  resolveTextChunksWithFallback,
} from "openclaw/plugin-sdk/reply-payload";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { stripReasoningTagsFromText } from "openclaw/plugin-sdk/text-chunking";
import type { ClawdbotConfig, OutboundIdentity, ReplyPayload, RuntimeEnv } from "../runtime-api.js";
import { resolveFeishuRuntimeAccount } from "./accounts.js";
import { resolveConfiguredHttpTimeoutMs } from "./client-timeout.js";
import { createFeishuClient } from "./client.js";
import { resolveCardHeader, resolveCardNote } from "./identity-header.js";
import {
  chunkFeishuPostMarkdown,
  materializeFeishuPostMarkdownSoftBreaks,
  shouldUseFeishuCard,
} from "./markdown.js";
import { buildFeishuMediaFallbackText } from "./media-fallback.js";
import { sendMediaFeishu, shouldSuppressFeishuTextForVoiceMedia } from "./media.js";
import type { MentionTarget } from "./mention-target.types.js";
import {
  consumeFeishuPresentationFallbackMarker,
  renderFeishuReplyPayload,
  withinCardTableLimit,
} from "./presentation-card.js";
import {
  createFeishuPartialReplyDeliveryError,
  createFeishuReplyDeliveryResult,
  mergeFeishuReplyDeliveryResults,
  noVisibleFeishuReplyDelivery,
  type FeishuReplyDeliveryResult,
  type FeishuReplyDeliveryResultWithFinalization,
  type FeishuReplyDeliverySource,
} from "./reply-delivery-result.js";
import {
  activeFeishuReplySenders,
  streamingStartBackoffUntilByAccount,
  type FeishuActiveReplySender,
} from "./reply-dispatcher-state.js";
import { getFeishuRuntime } from "./runtime.js";
import {
  chunkFeishuCardMarkdown,
  sendCardFeishu,
  sendMessageFeishu,
  sendStructuredCardFeishu,
} from "./send.js";
import { FeishuStreamingSession } from "./streaming-card.js";
import { queueFeishuStreamingUpdate } from "./streaming-update.js";
import { normalizeFeishuTarget, resolveReceiveIdType } from "./targets.js";
import { addTypingIndicator, removeTypingIndicator, type TypingIndicatorState } from "./typing.js";

function unpackDeliveryError(error: unknown) {
  const partial = isChannelPartialDeliveryError(error) ? error.deliveryResult : undefined;
  return {
    partial,
    cause: partial && error instanceof Error ? (error.cause ?? error) : error,
  };
}

function mergeStreamingFinalText(
  previousText: string,
  nextText: string,
  appendError: boolean,
): string {
  if (!appendError || !previousText || nextText.startsWith(previousText)) {
    return nextText;
  }
  if (previousText.endsWith(`\n\n${nextText}`)) {
    return previousText;
  }
  return `${previousText}\n\n${nextText}`;
}

/** Maximum age (ms) for a message to receive a typing indicator reaction.
 * Messages older than this are likely replays after context compaction. */
const TYPING_INDICATOR_MAX_AGE_MS = 2 * 60_000;
const MS_EPOCH_MIN = 1_000_000_000_000;
const STREAMING_START_FAILURE_BACKOFF_MS = 60_000;
const SUPPRESSED_FINAL_REASONS = new Set([
  "cancelled_by_reply_payload_sending_hook",
  "empty_after_reply_payload_sending_hook",
  "cancelled_by_message_sending_hook",
  "empty_after_message_sending_hook",
  "channel_transform",
]);
const NO_VISIBLE_REPLY_FALLBACK_TEXT =
  "⚠️ This reply completed without visible content. The turn may have been interrupted; please retry or ask me to recover from recent context.";

function isStreamingStartBackedOff(accountId: string): boolean {
  const backoffUntil = streamingStartBackoffUntilByAccount.get(accountId);
  if (backoffUntil === undefined) {
    return false;
  }
  if (backoffUntil <= performance.now()) {
    streamingStartBackoffUntilByAccount.delete(accountId);
    return false;
  }
  return true;
}

function normalizeEpochMs(timestamp: number | undefined): number | undefined {
  if (!Number.isFinite(timestamp) || timestamp === undefined || timestamp <= 0) {
    return undefined;
  }
  // Defensive normalization: some payloads use seconds, others milliseconds.
  // Values below 1e12 are treated as epoch-seconds.
  return timestamp < MS_EPOCH_MIN ? timestamp * 1000 : timestamp;
}

type CreateFeishuReplyDispatcherParams = {
  cfg: ClawdbotConfig;
  agentId: string;
  runtime: RuntimeEnv;
  chatId: string;
  sendTarget: string;
  sourceTarget?: string;
  allowReasoningPreview?: boolean;
  replyToMessageId?: string;
  typingTargetMessageId?: string;
  /** When true, omit reply metadata from visible messages while keeping typing on its target. */
  skipReplyToInMessages?: boolean;
  replyInThread?: boolean;
  /** True when inbound message is already inside a thread/topic context */
  threadReply?: boolean;
  rootId?: string;
  accountId?: string;
  identity?: OutboundIdentity;
  mentionTargets?: MentionTarget[];
  /** Mentions required on every mention-capable text/card reply, used for bot-authored ingress. */
  requiredMentionTargets?: MentionTarget[];
  /** Epoch ms when the inbound message was created. Used to suppress typing
   *  indicators on old/replayed messages after context compaction. */
  messageCreateTimeMs?: number;
  sessionKey?: string;
};

export function createFeishuReplyDispatcher(params: CreateFeishuReplyDispatcherParams) {
  const core = getFeishuRuntime();
  const {
    cfg,
    agentId,
    chatId,
    sendTarget,
    replyToMessageId,
    typingTargetMessageId: explicitTypingTargetMessageId,
    skipReplyToInMessages,
    replyInThread,
    threadReply,
    rootId,
    accountId,
    identity,
    mentionTargets,
    requiredMentionTargets,
  } = params;
  const sendReplyToMessageId = skipReplyToInMessages ? undefined : replyToMessageId;
  const typingTargetMessageId = explicitTypingTargetMessageId?.trim() || replyToMessageId;
  const threadReplyMode = threadReply === true;
  const effectiveReplyInThread = threadReplyMode ? true : replyInThread;
  const allowTopLevelReplyFallback =
    threadReplyMode &&
    rootId !== undefined &&
    sendReplyToMessageId !== undefined &&
    sendReplyToMessageId !== rootId;
  const replyTarget = {
    cfg,
    to: sendTarget,
    replyToMessageId: sendReplyToMessageId,
    replyInThread: effectiveReplyInThread,
    allowTopLevelReplyFallback,
    accountId,
  };
  const account = resolveFeishuRuntimeAccount({ cfg, accountId });
  let typingState: TypingIndicatorState | null = null;
  // Reply text and card attribution share the same selected-model context.
  const { typingCallbacks, responsePrefix, responsePrefixContextProvider, onModelSelected } =
    createChannelMessageReplyPipeline({
      cfg,
      agentId,
      channel: "feishu",
      accountId,
      typing: {
        start: async () => {
          if (!account.config.typingIndicator || !typingTargetMessageId) {
            return;
          }
          // Skip typing indicator for old messages — likely replays after context
          // compaction that would flood users with stale notifications.
          const messageCreateTimeMs = normalizeEpochMs(params.messageCreateTimeMs);
          if (
            messageCreateTimeMs !== undefined &&
            Date.now() - messageCreateTimeMs > TYPING_INDICATOR_MAX_AGE_MS
          ) {
            return;
          }
          // Feishu reactions persist until explicitly removed, so skip keepalive
          // re-adds when a reaction already exists. Re-adding the same emoji
          // triggers a new push notification for every call.
          if (typingState?.reactionId) {
            return;
          }
          typingState = await addTypingIndicator({
            cfg,
            messageId: typingTargetMessageId,
            accountId,
            runtime: params.runtime,
          });
        },
        stop: async () => {
          if (!typingState) {
            return;
          }
          await removeTypingIndicator({
            cfg,
            state: typingState,
            accountId,
            runtime: params.runtime,
          });
          typingState = null;
        },
        onStartError: (err) =>
          logTypingFailure({
            log: (message) => params.runtime.log(message),
            channel: "feishu",
            action: "start",
            error: err,
          }),
        onStopError: (err) =>
          logTypingFailure({
            log: (message) => params.runtime.log(message),
            channel: "feishu",
            action: "stop",
            error: err,
          }),
      },
    });

  const textChunkLimit = core.channel.text.resolveTextChunkLimit(cfg, "feishu", accountId, {
    fallbackLimit: 4000,
  });
  const chunkMode = core.channel.text.resolveChunkMode(cfg, "feishu", accountId);
  const tableMode = core.channel.text.resolveMarkdownTableMode({ cfg, channel: "feishu" });
  const renderMode = account.config.renderMode ?? "auto";
  // Streaming cards cannot attach native mention recipients. Bot-authored ingress
  // therefore uses normal cards/posts so every emitted unit reaches the peer bot.
  const streamingEnabled =
    !requiredMentionTargets?.length &&
    resolveChannelPreviewStreamMode(account.config, "partial") !== "off" &&
    renderMode !== "raw";
  const hookRunner = getGlobalHookRunner();
  const modifyingHooksRegistered =
    hookRunner?.hasHooks("reply_payload_sending") || hookRunner?.hasHooks("message_sending");
  // A preview exists before modifying hooks accept the logical payload, so suppress all eager
  // CardKit activity whenever either hook could rewrite or cancel the eventual send.
  const previewStreamingEnabled = streamingEnabled && !modifyingHooksRegistered;
  const coreBlockStreamingEnabled = resolveChannelStreamingBlockEnabled(account.config) === true;
  const reasoningPreviewEnabled = previewStreamingEnabled && params.allowReasoningPreview === true;

  let streaming: FeishuStreamingSession | null = null;
  let streamText = "";
  let lastPartial = "";
  let previewText = "";
  let previewBlockOffset = 0;
  let reasoningText = "";
  let statusLine = "";
  let modelWaitLine = "";
  let snapshotBaseText = "";
  const snapshotPrefixLengths = new Map<number, number>();
  // Partial previews are replaceable; only committed final text may precede an error notice.
  let hasStreamingFinalText = false;
  const deliveredFinalTexts = new Set<string>();
  type StreamingDisposition = "closed" | "discarded";
  type StreamingCloseOutcome = {
    disposition: StreamingDisposition;
    result: FeishuReplyDeliveryResult;
    content?: string;
    error?: unknown;
  };
  let lastStreamingSettlement: StreamingCloseOutcome | undefined;
  let sentIndependentBlockText = false;
  let partialUpdateQueue: Promise<void> = Promise.resolve();
  let streamingStartPromise: Promise<void> | null = null;
  let inFlightStreamingClose: Promise<StreamingCloseOutcome> | undefined;
  let closingStreamingText: string | undefined;
  let visibleReplySent = false;
  type ReplyOutcome =
    | { kind: "skipped"; reason: string; assistantMessageIndex?: number }
    | { kind: "suppressed"; reason: string }
    | { kind: "failed" };
  let replyOutcome: ReplyOutcome | undefined;
  let idleSideEffectsPromise: Promise<void> = Promise.resolve();
  let activeIdleSideEffectsPromise: Promise<void> | null = null;
  let idleRequestedForReply = false;
  let replyLifecycleStateInitialized = false;
  type PendingStreamingDelivery = {
    result: FeishuReplyDeliveryResult;
    infoKind: string;
    resolve: (result: FeishuReplyDeliveryResult) => void;
    reject: (error: unknown) => void;
  };
  const pendingStreamingDeliveries: PendingStreamingDelivery[] = [];
  const formatReasoningPrefix = (thinking: string): string => {
    if (!thinking) {
      return "";
    }
    const withoutLabel = thinking.replace(/^(?:Reasoning:|Thinking\.{0,3})\s*/u, "");
    const plain = withoutLabel.replace(/^_(.*)_$/gm, "$1");
    const lines = plain.split("\n").map((line) => `> ${line}`);
    return `> 💭 **Thinking**\n${lines.join("\n")}`;
  };

  const buildCombinedStreamText = (thinking: string, answer: string): string => {
    const content = [formatReasoningPrefix(thinking), answer].filter(Boolean).join("\n\n---\n\n");
    return [content, modelWaitLine || statusLine].filter(Boolean).join("\n\n");
  };

  const flushStreamingCardUpdate = () => {
    partialUpdateQueue = queueFeishuStreamingUpdate({
      queue: partialUpdateQueue,
      session: streaming,
      startPromise: streamingStartPromise,
      text: buildCombinedStreamText(reasoningText, streamText),
      accountId: account.accountId,
      runtime: params.runtime,
    });
  };

  const queueStreamingUpdate = (nextText: string, mode: "snapshot" | "delta") => {
    if (!nextText || (mode === "snapshot" && nextText === lastPartial)) {
      return;
    }
    if (mode === "delta") {
      // Consume completed blocks in preview order, never by suffix overlap.
      let offset = previewBlockOffset;
      // Sentence chunks can omit the gap retained in the cumulative preview.
      if (!previewText.startsWith(nextText, offset)) {
        while (/\s/u.test(previewText.charAt(offset))) {
          offset++;
        }
      }
      if (previewText.startsWith(nextText, offset)) {
        previewBlockOffset = offset + nextText.length;
        return;
      }
      streamText = `${streamText}${nextText}`;
    } else {
      previewText = nextText;
      streamText = `${snapshotBaseText}${nextText}`;
    }
    lastPartial = nextText;
    flushStreamingCardUpdate();
  };

  const currentSendTarget = normalizeFeishuTarget(sendTarget) ?? sendTarget;
  const startStreaming = () => {
    if (
      !streamingEnabled ||
      streamingStartPromise ||
      streaming ||
      isStreamingStartBackedOff(account.accountId)
    ) {
      return;
    }
    streamingStartPromise = (async () => {
      const creds =
        account.appId && account.appSecret
          ? {
              appId: account.appId,
              appSecret: account.appSecret,
              domain: account.domain,
              httpTimeoutMs: resolveConfiguredHttpTimeoutMs(account),
            }
          : null;
      if (!creds) {
        return;
      }

      const session = new FeishuStreamingSession(createFeishuClient(account), creds, (message) =>
        params.runtime.log(`feishu[${account.accountId}] ${message}`),
      );
      streaming = session;
      try {
        const cardHeader = resolveCardHeader(agentId, identity);
        const cardNote = resolveCardNote(agentId, identity, responsePrefixContextProvider());
        await session.start(currentSendTarget, resolveReceiveIdType(sendTarget), {
          replyToMessageId: sendReplyToMessageId,
          replyInThread: effectiveReplyInThread,
          rootId,
          header: cardHeader,
          note: cardNote,
        });
        streamingStartBackoffUntilByAccount.delete(account.accountId);
      } catch (error) {
        streamingStartBackoffUntilByAccount.set(
          account.accountId,
          performance.now() + STREAMING_START_FAILURE_BACKOFF_MS,
        );
        params.runtime.error(
          `feishu[${account.accountId}]: streaming start failed; using non-streaming card fallback for ${
            STREAMING_START_FAILURE_BACKOFF_MS / 1000
          }s: ${String(error)}`,
        );
        if (streaming === session) {
          streaming = null;
          streamingStartPromise = null;
        }
      }
    })();
  };

  const resetStreamingState = () => {
    streaming = null;
    streamingStartPromise = null;
    partialUpdateQueue = Promise.resolve();
    streamText = "";
    lastPartial = "";
    reasoningText = "";
    statusLine = "";
    modelWaitLine = "";
    snapshotBaseText = "";
    snapshotPrefixLengths.clear();
    hasStreamingFinalText = false;
  };

  const performStreamingClose = async (
    disposition: StreamingDisposition,
  ): Promise<StreamingCloseOutcome> => {
    const streamingToClose = streaming;
    if (!streamingToClose) {
      return lastStreamingSettlement ?? { disposition, result: noVisibleFeishuReplyDelivery };
    }
    const startPromiseToClose = streamingStartPromise;
    const updateQueueToClose = partialUpdateQueue;
    const finalizedAnswerText = streamText;
    const finalizedReasoningText = reasoningText;
    const outcome = {
      disposition,
      content: finalizedAnswerText,
    };
    resetStreamingState();
    try {
      if (startPromiseToClose) {
        await startPromiseToClose;
      }
      await updateQueueToClose;
      let result = noVisibleFeishuReplyDelivery;
      let finalizationError: unknown;
      if (streamingToClose.isActive()) {
        statusLine = "";
        const text = buildCombinedStreamText(finalizedReasoningText, finalizedAnswerText);
        try {
          if (disposition === "discarded") {
            result = await streamingToClose.discard();
          } else {
            const finalNote = resolveCardNote(agentId, identity, responsePrefixContextProvider());
            result = await streamingToClose.closeWithResult(text, { note: finalNote });
          }
        } catch (error: unknown) {
          if (!isChannelPartialDeliveryError(error)) {
            throw error;
          }
          result = error.deliveryResult;
          finalizationError = error;
        }
        visibleReplySent ||= result.visibleReplySent === true;
        // Only a retained final can satisfy a duplicate text payload. Requested removal
        // and actual accepted content are separate facts when provider cleanup fails.
        if (
          disposition === "closed" &&
          result.visibleReplySent &&
          finalizedAnswerText &&
          (finalizationError === undefined || result.content === text)
        ) {
          deliveredFinalTexts.add(finalizedAnswerText);
        }
      }
      return {
        ...outcome,
        result,
        ...(finalizationError === undefined ? {} : { error: finalizationError }),
      };
    } catch (error: unknown) {
      return {
        ...outcome,
        result: noVisibleFeishuReplyDelivery,
        error,
      };
    }
  };

  const closeStreaming = (
    disposition: StreamingDisposition = "closed",
  ): Promise<StreamingCloseOutcome> => {
    if (inFlightStreamingClose) {
      return inFlightStreamingClose;
    }
    // Replies are serialized. Keep the latest receipt for media and duplicate
    // final text; overlapping independent closes are best effort.
    closingStreamingText = streamText;
    inFlightStreamingClose = performStreamingClose(disposition).then((outcome) => {
      lastStreamingSettlement = outcome;
      inFlightStreamingClose = undefined;
      closingStreamingText = undefined;
      return outcome;
    });
    return inFlightStreamingClose;
  };

  const deferStreamingDelivery = (
    result: FeishuReplyDeliveryResult,
    infoKind: string,
  ): FeishuReplyDeliveryResultWithFinalization => {
    const { promise: finalization, resolve, reject } = createDeferred<FeishuReplyDeliveryResult>();
    pendingStreamingDeliveries.push({ result, infoKind, resolve, reject });
    if (idleRequestedForReply) {
      void queueIdleSideEffects().catch((error: unknown) =>
        params.runtime.error(
          `feishu[${account.accountId}] late reply finalization failed: ${String(error)}`,
        ),
      );
    }
    return { ...noVisibleFeishuReplyDelivery, finalization };
  };

  const discardStreamingPreview = async () => {
    if (inFlightStreamingClose && !streaming) {
      return;
    }
    const outcome = await closeStreaming("discarded");
    if (outcome.error !== undefined) {
      throw toFeishuError(outcome.error);
    }
  };

  const updateStreamingStatusLine = (nextStatusLine: string, startIfNeeded = true) => {
    statusLine = nextStatusLine;
    const hasStreamingSession = streamingStartPromise || streaming?.isActive();
    if (!hasStreamingSession && (!startIfNeeded || renderMode !== "card")) {
      return false;
    }
    startStreaming();
    flushStreamingCardUpdate();
    return false;
  };

  const sendTextReply = async (
    text: string,
    infoKind: string,
    {
      useCard,
      firstChunkMentions,
      preparedPostText,
    }: {
      useCard?: boolean;
      firstChunkMentions?: MentionTarget[];
      preparedPostText?: boolean;
    } = {},
  ): Promise<FeishuReplyDeliveryResult> => {
    const header = useCard ? resolveCardHeader(agentId, identity) : undefined;
    const note = useCard
      ? resolveCardNote(agentId, identity, responsePrefixContextProvider())
      : undefined;
    const chunkSource = useCard
      ? text
      : materializeFeishuPostMarkdownSoftBreaks(
          core.channel.text.convertMarkdownTables(text, tableMode),
        );
    const initialChunks = core.channel.text.chunkMarkdownTextWithMode(
      chunkSource,
      textChunkLimit,
      chunkMode,
    );
    const chunkOptions = {
      text: chunkSource,
      limit: textChunkLimit,
      mode: chunkMode,
      firstChunkMentions,
      chunkMentions: requiredMentionTargets,
      initialChunks,
    };
    const chunks = resolveTextChunksWithFallback(
      chunkSource,
      useCard
        ? chunkFeishuCardMarkdown({
            ...chunkOptions,
            header,
            note,
          })
        : chunkFeishuPostMarkdown(chunkOptions),
    );
    const kind = useCard ? "card" : "text";
    const results: FeishuReplyDeliverySource[] = [];
    const acceptedChunks: string[] = [];
    for (const [index, chunk] of chunks.entries()) {
      const mentions = [
        ...(requiredMentionTargets ?? []),
        ...(index === 0 ? (firstChunkMentions ?? []) : []),
      ];
      try {
        const sendParams = {
          ...replyTarget,
          text: chunk,
          ...(mentions.length > 0 ? { mentions } : {}),
        };
        const result = useCard
          ? await sendStructuredCardFeishu({ ...sendParams, header, note })
          : await sendMessageFeishu({
              ...sendParams,
              ...(preparedPostText ? { preparedPostText: true } : {}),
            });
        results.push(result);
        acceptedChunks.push(chunk);
        visibleReplySent = true;
      } catch (error: unknown) {
        const { partial: acceptedChunk } = unpackDeliveryError(error);
        if (acceptedChunk) {
          acceptedChunks.push(acceptedChunk.content ?? chunk);
          visibleReplySent = true;
        }
        throw createFeishuPartialReplyDeliveryError(error, {
          ...acceptedChunk,
          ...createFeishuReplyDeliveryResult({
            results,
            visibleReplySent: results.length > 0 || acceptedChunk !== undefined,
            content: acceptedChunks.join(""),
            kind,
          }),
        });
      }
    }
    if (infoKind === "final") {
      deliveredFinalTexts.add(text);
    }
    return createFeishuReplyDeliveryResult({
      results,
      visibleReplySent: results.length > 0,
      content: text,
      kind,
    });
  };

  const sendMediaReplies = async (
    mediaUrls: readonly string[],
    audioAsVoice: boolean | undefined,
    fallbackText?: string,
  ): Promise<FeishuReplyDeliveryResult> => {
    let sentFallbackText = false;
    let degradedVoice = false;
    const results: FeishuReplyDeliveryResult[] = [];
    try {
      for (const mediaUrl of mediaUrls) {
        try {
          const result = await sendMediaFeishu({
            ...replyTarget,
            mediaUrl,
            mediaAccess: resolveOutboundMediaAccessForConfig(cfg),
            ...(audioAsVoice === true ? { audioAsVoice } : {}),
          });
          results.push(
            createFeishuReplyDeliveryResult({
              results: [result],
              visibleReplySent: true,
              kind: result?.voiceIntentDegradedToFile ? "media" : undefined,
            }),
          );
          visibleReplySent = true;
          degradedVoice ||= result?.voiceIntentDegradedToFile === true;
        } catch (error: unknown) {
          if (fallbackText === undefined) {
            throw error;
          }
          if (isChannelPartialDeliveryError(error)) {
            // The attachment is already visible; text recovery would duplicate delivery.
            visibleReplySent = true;
            throw toFeishuError(error);
          }
          const notice = await buildFeishuMediaFallbackText({
            text: sentFallbackText ? undefined : fallbackText,
            mediaUrl,
          });
          sentFallbackText = true;
          results.push(await sendTextReply(notice, "final"));
        }
      }
      if (degradedVoice && fallbackText && !sentFallbackText) {
        results.push(await sendTextReply(fallbackText, "final"));
      }
    } catch (error: unknown) {
      if (isChannelPartialDeliveryError(error)) {
        visibleReplySent = true;
        results.push(error.deliveryResult);
      }
      throw createFeishuPartialReplyDeliveryError(error, mergeFeishuReplyDeliveryResults(results));
    }
    return mergeFeishuReplyDeliveryResults(results);
  };

  const ensureNoVisibleReplyFallback = async (reason: string): Promise<boolean> => {
    await idleSideEffectsPromise;
    if (visibleReplySent) {
      return false;
    }
    if (
      replyOutcome?.kind === "suppressed" ||
      (replyOutcome?.kind === "skipped" && replyOutcome.reason === "silent")
    ) {
      params.runtime.log?.(
        `feishu[${account.accountId}]: no-visible-reply fallback skipped for ${replyOutcome.reason} (${reason})`,
      );
      return false;
    }
    await sendMessageFeishu({
      ...replyTarget,
      text: NO_VISIBLE_REPLY_FALLBACK_TEXT,
      ...(requiredMentionTargets?.length ? { mentions: requiredMentionTargets } : {}),
    });
    visibleReplySent = true;
    params.runtime.error?.(
      `feishu[${account.accountId}]: sent no-visible-reply fallback (${reason})`,
    );
    return true;
  };

  const streamingRecoveries = new WeakMap<
    FeishuReplyDeliveryResult,
    Map<string, Promise<FeishuReplyDeliveryResult>>
  >();

  const finalizeStreamingDelivery = async (
    { disposition, result, error }: StreamingCloseOutcome,
    content: string | undefined,
    infoKind: string,
  ): Promise<{
    result: FeishuReplyDeliveryResult;
    fallbackFailure?: { cause: unknown; partial?: FeishuReplyDeliveryResult };
  }> => {
    // A visible card whose final write was rejected only shows a stale preview; the
    // completed answer still has to reach the chat through a static card/message.
    if (
      disposition === "discarded" ||
      (result.visibleReplySent && result.finalTextAccepted !== false) ||
      !content?.trim()
    ) {
      return { result };
    }
    let recoveries = streamingRecoveries.get(result);
    if (!recoveries) {
      recoveries = new Map();
      streamingRecoveries.set(result, recoveries);
    }
    let recovery = recoveries.get(content);
    if (!recovery) {
      recovery = sendTextReply(content, infoKind, {
        useCard: withinCardTableLimit(content),
        preparedPostText: true,
      }).then((delivered) => {
        lastStreamingSettlement = { disposition: "closed", result: delivered, content };
        return delivered;
      });
      recoveries.set(content, recovery);
    }
    try {
      return { result: await recovery };
    } catch (fallbackError: unknown) {
      const { cause, partial } = unpackDeliveryError(fallbackError);
      return {
        result,
        fallbackFailure: {
          cause:
            error === undefined
              ? cause
              : new AggregateError(
                  [error, cause],
                  "Feishu streaming finalization and static fallback failed",
                ),
          partial,
        },
      };
    }
  };

  function queueIdleSideEffects(): Promise<void> {
    idleRequestedForReply = true;
    if (activeIdleSideEffectsPromise) {
      return activeIdleSideEffectsPromise;
    }
    const nextIdleSideEffects = idleSideEffectsPromise.then(async () => {
      try {
        do {
          // Include deliveries appended while CardKit close is in flight; every returned
          // finalization promise must be owned by this idle pass or a later loop iteration.
          const completions = pendingStreamingDeliveries.splice(0);
          const closeOutcome: StreamingCloseOutcome =
            streaming || inFlightStreamingClose
              ? await closeStreaming()
              : completions.length > 0 && lastStreamingSettlement
                ? lastStreamingSettlement
                : { disposition: "closed", result: noVisibleFeishuReplyDelivery };
          for (const completion of completions) {
            const { result, fallbackFailure } = await finalizeStreamingDelivery(
              closeOutcome,
              completion.result.content,
              completion.infoKind,
            );
            const discarded = closeOutcome.disposition === "discarded";
            const partial = fallbackFailure?.partial;
            // The finalized card is the public identity; each logical payload retains its own text.
            const retained = mergeFeishuReplyDeliveryResults(
              [result, ...(partial ? [partial] : []), completion.result],
              discarded
                ? (result.content ?? "")
                : fallbackFailure || closeOutcome.error !== undefined
                  ? (partial?.content ?? result.content ?? completion.result.content)
                  : (completion.result.content ?? result.content),
            );
            if (fallbackFailure || closeOutcome.error !== undefined) {
              const cause = fallbackFailure
                ? fallbackFailure.cause
                : discarded
                  ? closeOutcome.error
                  : unpackDeliveryError(closeOutcome.error).cause;
              completion.reject(createFeishuPartialReplyDeliveryError(cause, retained));
            } else {
              completion.resolve(retained);
            }
          }
          if (closeOutcome.error !== undefined) {
            throw toFeishuError(closeOutcome.error);
          }
        } while (pendingStreamingDeliveries.length > 0);
      } finally {
        typingCallbacks?.onIdle?.();
      }
    });
    activeIdleSideEffectsPromise = nextIdleSideEffects;
    idleSideEffectsPromise = nextIdleSideEffects.catch(() => {});
    const finishIdleSideEffects = () => {
      if (activeIdleSideEffectsPromise === nextIdleSideEffects) {
        activeIdleSideEffectsPromise = null;
      }
      if (pendingStreamingDeliveries.length > 0) {
        void queueIdleSideEffects().catch((error: unknown) =>
          params.runtime.error(
            `feishu[${account.accountId}] queued reply finalization failed: ${String(error)}`,
          ),
        );
      }
    };
    void nextIdleSideEffects.then(finishIdleSideEffects, finishIdleSideEffects);
    return nextIdleSideEffects;
  }

  const throwStreamingDeliveryFailure = async (paramsLocal: {
    error: unknown;
    content: string;
    infoKind: string;
  }): Promise<never> => {
    const settlement = await closeStreaming();
    const { result: finalized, fallbackFailure } = await finalizeStreamingDelivery(
      settlement,
      paramsLocal.content,
      paramsLocal.infoKind,
    );
    const fallbackPartial = fallbackFailure?.partial;
    const finalizationError = fallbackFailure ? fallbackFailure.cause : settlement.error;
    const { cause: mediaCause, partial: mediaPartial } = unpackDeliveryError(paramsLocal.error);
    const accepted = mergeFeishuReplyDeliveryResults(
      [
        finalized,
        ...(fallbackPartial ? [fallbackPartial] : []),
        ...(mediaPartial ? [mediaPartial] : []),
      ],
      settlement.disposition === "discarded"
        ? (finalized.content ?? "")
        : fallbackPartial?.visibleReplySent === true
          ? fallbackPartial.content
          : finalized.visibleReplySent === true
            ? finalized.content
            : paramsLocal.content,
    );
    const cause = finalizationError
      ? new AggregateError(
          [
            mediaCause,
            finalizationError instanceof Error &&
            (isChannelPartialDeliveryError(finalizationError) || settlement.error === undefined)
              ? (finalizationError.cause ?? finalizationError)
              : finalizationError,
          ],
          "Feishu reply delivery and streaming finalization failed",
        )
      : mediaCause;
    throw createFeishuPartialReplyDeliveryError(cause, accepted);
  };

  const dispatcherOptions: NonNullable<ChannelInboundTurnPlan["dispatcherOptions"]> = {
    responsePrefix,
    responsePrefixContextProvider,
    humanDelay: resolveHumanDelayConfig(cfg, agentId),
    onSkip: (_payload, info) => {
      if (
        replyOutcome?.kind !== "failed" &&
        (info.kind === "final" || (info.kind === "block" && info.reason === "silent"))
      ) {
        replyOutcome = {
          kind: "skipped",
          reason: info.reason,
          assistantMessageIndex: info.assistantMessageIndex,
        };
      }
    },
    beforeDeliver: (payload, info) => {
      // Enqueue-time silence may be newer than this queued block. Reset before either
      // modifying hook, since cancellation skips native delivery entirely.
      const preservesNewerSilence =
        replyOutcome?.kind === "skipped" &&
        replyOutcome.reason === "silent" &&
        info.kind !== "final" &&
        replyOutcome.assistantMessageIndex !== undefined &&
        info.assistantMessageIndex !== undefined &&
        info.assistantMessageIndex < replyOutcome.assistantMessageIndex;
      if (!preservesNewerSilence && replyOutcome?.kind !== "failed") {
        replyOutcome = undefined;
      }
      return payload;
    },
    onReplyStart: async () => {
      if (!replyLifecycleStateInitialized) {
        replyLifecycleStateInitialized = true;
        deliveredFinalTexts.clear();
        lastStreamingSettlement = undefined;
        sentIndependentBlockText = false;
        idleRequestedForReply = false;
        visibleReplySent = false;
        replyOutcome = undefined;
      }
      if (previewStreamingEnabled && renderMode === "card") {
        startStreaming();
      }
      await typingCallbacks?.onReplyStart?.();
    },
    onIdle: queueIdleSideEffects,
    onCleanup: () => {
      typingCallbacks?.onCleanup?.();
    },
  };
  const handleDeliveryError = async (error: unknown, info: { kind: string }) => {
    if (info.kind === "final") {
      // Later suppression cannot erase a failed final; accepted visibility still
      // prevents recovery from duplicating any native reply.
      replyOutcome = { kind: "failed" };
    }
    if (isChannelPartialDeliveryError(error)) {
      // Core invokes this before no-visible recovery; keep accepted sends visible even
      // when their normal success bookkeeping could not run.
      visibleReplySent = true;
    }
    params.runtime.error(
      `feishu[${account.accountId}] ${info.kind} reply failed: ${String(error)}`,
    );
    await queueIdleSideEffects().catch((cleanupError: unknown) =>
      params.runtime.error(
        `feishu[${account.accountId}] reply error cleanup failed: ${String(cleanupError)}`,
      ),
    );
  };
  const delivery: ChannelInboundTurnPlan["delivery"] = {
    observeMessageSent: true,
    onDelivered: (_payload, info, result) => {
      if (result?.visibleReplySent) {
        visibleReplySent = true;
        if (info.kind === "final") {
          replyOutcome = undefined;
        }
        return;
      }
      const reason = result?.suppression?.reason;
      if (
        info.kind === "final" &&
        replyOutcome?.kind !== "failed" &&
        reason &&
        SUPPRESSED_FINAL_REASONS.has(reason)
      ) {
        replyOutcome = { kind: "suppressed", reason };
      }
    },
    deliver: async (inputPayload: ReplyPayload, info) => {
      // Delivery runs after modifying hooks. Render here so native cards carry the
      // accepted prose, and a canceled payload never creates a card.
      const prepared = await renderFeishuReplyPayload(inputPayload, {
        to: sendTarget,
        identity,
        // Cards notify only required bot recipients; incoming user mentions remain context.
        mentions: requiredMentionTargets,
      });
      const { payload, presentationFallback } = consumeFeishuPresentationFallbackMarker(
        prepared.payload,
      );
      const presentationCard = prepared.card;
      const hasPresentationFallback = presentationFallback?.hasVisibleContent === true;
      const hasIndependentPresentation = presentationCard !== undefined || hasPresentationFallback;
      const { kind, assistantMessageIndex } = info;
      const isFinal = kind === "final";
      const isBlock = kind === "block";
      const { text: resolvedText, audioAsVoice } = payload;
      const {
        text: replyText,
        hasText,
        mediaUrls,
        hasMedia,
      } = resolveSendableOutboundReplyParts(payload, {
        text:
          payload.isReasoning && resolvedText ? formatReasoningMessage(resolvedText) : resolvedText,
      });
      // A retained final belongs to the earlier answer, not to its silent continuation.
      const prefixLength =
        assistantMessageIndex === undefined
          ? undefined
          : snapshotPrefixLengths.get(assistantMessageIndex);
      const text =
        isFinal && !hasIndependentPresentation
          ? mergeStreamingFinalText(
              streamText,
              payload.isError
                ? replyText
                : `${snapshotBaseText.slice(0, prefixLength)}${replyText}`,
              payload.isError === true && hasStreamingFinalText,
            )
          : replyText;
      const ttsSupplement = getReplyPayloadTtsSupplement(payload);
      const ttsTextAlreadyVisible = ttsSupplement?.visibleTextAlreadyDelivered === true;
      const hasVoiceMedia = mediaUrls.some((mediaUrl) =>
        shouldSuppressFeishuTextForVoiceMedia({ mediaUrl, audioAsVoice, ttsSupplement }),
      );
      const duplicateFinal =
        isFinal && !hasIndependentPresentation && hasText && deliveredFinalTexts.has(text);
      const shouldDeliverText =
        hasText && (!hasVoiceMedia || hasPresentationFallback) && !duplicateFinal;
      const priorClosedStreamingSettlement =
        duplicateFinal && lastStreamingSettlement?.content === text
          ? lastStreamingSettlement
          : undefined;
      if (!shouldDeliverText && !hasMedia && !presentationCard) {
        if (priorClosedStreamingSettlement?.error !== undefined) {
          throw toFeishuError(priorClosedStreamingSettlement.error);
        }
        return priorClosedStreamingSettlement?.result ?? noVisibleFeishuReplyDelivery;
      }

      const deliveredResults: FeishuReplyDeliveryResult[] = priorClosedStreamingSettlement
        ? [priorClosedStreamingSettlement.result]
        : [];
      const collectDelivery = async (
        pending: Promise<FeishuReplyDeliveryResult>,
        acceptedContent?: string,
      ): Promise<void> => {
        try {
          deliveredResults.push(await pending);
        } catch (error: unknown) {
          const { cause, partial } = unpackDeliveryError(error);
          const accumulated = mergeFeishuReplyDeliveryResults([
            ...deliveredResults,
            ...(partial ? [{ ...partial, content: partial.content ?? acceptedContent }] : []),
          ]);
          throw createFeishuPartialReplyDeliveryError(
            cause,
            // Media-only acceptance has no caption; omission would make core report
            // the rejected card's original prose as delivered.
            { ...accumulated, content: accumulated.content ?? "" },
          );
        }
      };

      // Error controls supplement a committed answer. Only a replacement final may
      // discard it; block/tool controls also leave the earlier reply owned by idle.
      const oversizedFinal = isFinal && hasText && text.length > textChunkLimit;
      const shouldDiscardStreamingPreview =
        isFinal &&
        (hasIndependentPresentation
          ? !(payload.isError === true && hasStreamingFinalText)
          : oversizedFinal || duplicateFinal || (hasVoiceMedia && !ttsTextAlreadyVisible));
      if (shouldDiscardStreamingPreview) {
        await discardStreamingPreview();
      }

      if (presentationCard) {
        // A logical card owns its controls and attachments even when its prose repeats.
        if (hasMedia) {
          await collectDelivery(sendMediaReplies(mediaUrls, audioAsVoice));
        }
        await collectDelivery(
          sendCardFeishu({
            ...replyTarget,
            card: presentationCard,
          }).then((result) =>
            createFeishuReplyDeliveryResult({
              results: [result],
              visibleReplySent: true,
              content: resolvedText,
              kind: "card",
            }),
          ),
          resolvedText,
        );
        visibleReplySent = true;
        return mergeFeishuReplyDeliveryResults(deliveredResults, resolvedText);
      }

      if (shouldDeliverText) {
        // Feishu's table ceiling applies to static card elements, not CardKit's streamed markdown.
        // Keep the intents separate so an active preview cannot fork into an independent post.
        const cardRequested =
          renderMode === "card" ||
          (isBlock && coreBlockStreamingEnabled && renderMode !== "raw") ||
          (renderMode === "auto" && shouldUseFeishuCard(text));
        const useStreamingCard =
          streamingEnabled && !oversizedFinal && (isFinal || (isBlock && cardRequested));
        // Later finals replace stream text. Each presentation fallback owns a
        // separate message; ordinary blocks retain their streaming policy.
        if (hasPresentationFallback || (isBlock && !useStreamingCard)) {
          if (hasPresentationFallback || coreBlockStreamingEnabled || hasMedia) {
            await collectDelivery(
              sendTextReply(text, kind, {
                firstChunkMentions:
                  isFinal || (isBlock && !sentIndependentBlockText) ? mentionTargets : undefined,
                useCard:
                  !hasPresentationFallback && renderMode === "card" && withinCardTableLimit(text),
              }),
            );
            if (isBlock) {
              sentIndependentBlockText = true;
            }
            if (hasMedia) {
              await collectDelivery(sendMediaReplies(mediaUrls, audioAsVoice));
            }
          }
          return mergeFeishuReplyDeliveryResults(deliveredResults, text);
        }

        const matchingClosingStream =
          inFlightStreamingClose !== undefined && closingStreamingText === text;
        if (useStreamingCard && !matchingClosingStream) {
          startStreaming();
          if (streamingStartPromise) {
            await streamingStartPromise;
          }
        }
        if ((isBlock || isFinal) && (streaming?.isActive() || matchingClosingStream)) {
          if (!matchingClosingStream) {
            if (isBlock) {
              // Some runtimes emit block payloads without onPartial/final callbacks.
              // Mirror block text into streamText so onIdle close still sends content.
              queueStreamingUpdate(text, "delta");
            } else {
              // Final payloads can be cumulative snapshots or independent
              // notices. Preserve both when the latter arrives after an answer.
              streamText = text;
              hasStreamingFinalText = true;
              flushStreamingCardUpdate();
            }
          }
          if (hasMedia) {
            try {
              await collectDelivery(sendMediaReplies(mediaUrls, audioAsVoice));
            } catch (error: unknown) {
              await throwStreamingDeliveryFailure({ error, content: text, infoKind: kind });
            }
          }
          return deferStreamingDelivery(
            mergeFeishuReplyDeliveryResults(deliveredResults, text),
            kind,
          );
        }

        // Streaming eligibility can still fall back to a static card, so the provider ceiling
        // also applies when startup is unavailable or another generation is closing.
        const useCard =
          (cardRequested || (useStreamingCard && !isStreamingStartBackedOff(account.accountId))) &&
          withinCardTableLimit(text);
        deliveredResults.push(
          await sendTextReply(text, kind, {
            useCard,
            firstChunkMentions: !useCard && isFinal ? mentionTargets : undefined,
          }),
        );
      }

      if (hasMedia) {
        await collectDelivery(
          sendMediaReplies(
            mediaUrls,
            audioAsVoice,
            !shouldDeliverText && !ttsTextAlreadyVisible && hasVoiceMedia && hasText
              ? text
              : undefined,
          ),
        );
      }
      const deliveredContent = hasVoiceMedia ? (deliveredResults.at(-1)?.content ?? text) : text;
      const result = mergeFeishuReplyDeliveryResults(deliveredResults, deliveredContent);
      if (priorClosedStreamingSettlement?.error !== undefined) {
        throw createFeishuPartialReplyDeliveryError(
          unpackDeliveryError(priorClosedStreamingSettlement.error).cause,
          result,
        );
      }
      return result;
    },
    // The shipped SDK declaration stays void; core still awaits the runtime promise.
    onError: handleDeliveryError as NonNullable<ChannelInboundTurnPlan["delivery"]["onError"]>,
  };

  const activeReplyKey = params.sessionKey
    ? JSON.stringify([account.accountId, params.sessionKey])
    : undefined;
  const sourceTarget = normalizeFeishuTarget(params.sourceTarget ?? sendTarget);
  const sendMessageToolReply: FeishuActiveReplySender = async (send) => {
    const target = normalizeFeishuTarget(send.to);
    const implicitSourceReply =
      send.replyToIdSource === "implicit" &&
      !send.replyInThread &&
      send.replyToMessageId === replyToMessageId;
    if (
      (target !== currentSendTarget && target !== chatId && target !== sourceTarget) ||
      (!implicitSourceReply &&
        (send.replyToMessageId !== sendReplyToMessageId ||
          send.replyInThread !== Boolean(effectiveReplyInThread)))
    ) {
      return undefined;
    }
    // Claim before any await so parallel final sends cannot overwrite one another.
    if (activeReplyKey) {
      activeFeishuReplySenders.delete(activeReplyKey);
    }
    let result = await delivery.deliver({ text: send.text }, { kind: "final" });
    if (result?.finalization) {
      const finalization = result.finalization;
      // The tool needs the finalized provider receipt before it can complete the run.
      // Close errors are retained in that receipt, not replaced with a second send.
      void queueIdleSideEffects().catch(() => {});
      result = await finalization;
    }
    if (!result?.visibleReplySent || !result.receipt?.primaryPlatformMessageId) {
      throw createFeishuPartialReplyDeliveryError(
        new Error("Feishu reply did not return an accepted message receipt"),
        result ?? noVisibleFeishuReplyDelivery,
      );
    }
    return {
      messageId: result.receipt.primaryPlatformMessageId,
      chatId: target ?? currentSendTarget,
      receipt: result.receipt,
    };
  };

  return {
    dispatcherOptions,
    delivery,
    replyOptions: {
      onPreparedAgentRunStart: () => {
        if (streamingEnabled && activeReplyKey) {
          activeFeishuReplySenders.set(activeReplyKey, sendMessageToolReply);
        }
      },
      onAgentRunTerminalOutcome: () => {
        if (
          activeReplyKey &&
          activeFeishuReplySenders.get(activeReplyKey) === sendMessageToolReply
        ) {
          activeFeishuReplySenders.delete(activeReplyKey);
        }
      },
      onModelSelected,
      disableBlockStreaming: !coreBlockStreamingEnabled,
      preserveProgressCallbackStartOrder: previewStreamingEnabled ? true : undefined,
      onPartialReply: previewStreamingEnabled
        ? (payload: ReplyPayload) => {
            if (!payload.text) {
              return false;
            }
            const cleaned = stripReasoningTagsFromText(payload.text, {
              mode: "strict",
              trim: "both",
            });
            if (!cleaned) {
              return false;
            }
            startStreaming();
            queueStreamingUpdate(cleaned, "snapshot");
            return false;
          }
        : undefined,
      onReasoningStream: reasoningPreviewEnabled
        ? (payload: ReplyPayload) => {
            if (!payload.text) {
              return false;
            }
            startStreaming();
            const nextThinking = formatReasoningMessage(payload.text);
            if (nextThinking) {
              reasoningText = nextThinking;
              flushStreamingCardUpdate();
            }
            return false;
          }
        : undefined,
      onReasoningEnd: reasoningPreviewEnabled ? () => false : undefined,
      onItemEvent: previewStreamingEnabled
        ? (payload: Parameters<NonNullable<GetReplyOptions["onItemEvent"]>>[0]) => {
            if (
              payload.kind === "preamble" ||
              payload.hideFromChannelProgress ||
              payload.suppressChannelProgress
            ) {
              return false;
            }
            if (payload.kind === "model-wait") {
              if (payload.phase === "end" && !modelWaitLine) {
                return false;
              }
              modelWaitLine = payload.phase === "end" ? "" : (payload.progressText ?? "");
              if (!modelWaitLine && !buildCombinedStreamText(reasoningText, streamText)) {
                return discardStreamingPreview().then(() => false);
              }
              return updateStreamingStatusLine(statusLine, payload.phase !== "end");
            }
            const { kind: itemKind, ...item } = payload;
            const statusLineLocal = formatChannelProgressDraftLineForEntry(
              account.config,
              { event: "item", itemKind, ...item },
              { toolIcons: true },
            );
            if (statusLineLocal) {
              return updateStreamingStatusLine(statusLineLocal);
            }
            return false;
          }
        : undefined,
      onAssistantMessageStart: previewStreamingEnabled
        ? (assistantMessageIndex?: number) => {
            // Snapshots cover one assistant message. Freeze earlier prose at the
            // source boundary so tool continuations cannot replace it.
            snapshotBaseText = streamText ? `${streamText}\n\n` : "";
            if (assistantMessageIndex !== undefined) {
              snapshotPrefixLengths.set(assistantMessageIndex, snapshotBaseText.length);
            }
            lastPartial = "";
            previewText = "";
            previewBlockOffset = 0;
            modelWaitLine = "";
            return updateStreamingStatusLine("", false);
          }
        : undefined,
      onCompactionStart: previewStreamingEnabled
        ? () => updateStreamingStatusLine("📦 **Compacting context...**")
        : undefined,
      onCompactionEnd: previewStreamingEnabled ? () => updateStreamingStatusLine("") : undefined,
    },
    ensureNoVisibleReplyFallback,
  };
}
