import { AllowedMentionsTypes, type APIAllowedMentions } from "discord-api-types/v10";
import { resolveAgentConfig, resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import {
  dispatchChannelInboundTurn,
  getGroupThreadDeliverySession,
  readAgentRunTerminalOutcome,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  bindIngressLifecycleToReplyOptions,
  type LivePreviewDeliveryResult,
  resolveChannelMessageSourceReplyDeliveryMode,
  resolveTranscriptBackedChannelFinalText,
} from "openclaw/plugin-sdk/channel-outbound";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-runtime";
import {
  getReplyPayloadTtsSupplement,
  isReplyPayloadNonTerminalToolErrorWarning,
  resolveSendableOutboundReplyParts,
} from "openclaw/plugin-sdk/reply-payload";
import { isReplyPayloadStatusNotice } from "openclaw/plugin-sdk/reply-reference";
import type {
  GetReplyOptions,
  ReplyDispatchRuntimeInfo,
  ReplyPayload,
} from "openclaw/plugin-sdk/reply-runtime";
import { danger, logVerbose, sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { getSessionEntryAsync, resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { beginDiscordActiveTurnThreadRoute } from "../active-turn-thread-route.js";
import { chunkDiscordTextWithMode } from "../chunk.js";
import { createDiscordRestClient } from "../client.js";
import { getChannelMessage } from "../internal/api.messages.js";
import { withDiscordReactionTracking } from "../internal/reaction-tracking.js";
import { Message } from "../internal/structures.js";
import { discordTextHasBroadcastMention } from "../mentions.js";
import { createDiscordHistoryEditWindow, type DiscordHistoryEditWindow } from "./history-edits.js";
import {
  resolveDiscordMessageSnapshots,
  resolveDiscordReferencedForwardMessage,
  resolveDiscordReferencedReplyMessage,
} from "./message-forwarded.js";
import { buildDiscordMessageProcessContext } from "./message-handler.context.js";
import type { DiscordMessagePreflightContext } from "./message-handler.preflight.types.js";
import { createDiscordMessageReactionRuntime } from "./message-handler.process-reactions.js";
import {
  createDiscordBeforePayloadDelivery,
  createDiscordMessageReplyRuntime,
  formatDiscordReasoningQuote,
  formatDiscordGroupThreadReply,
} from "./message-handler.process-reply-runtime.js";
import { completeDiscordSessionConflict } from "./message-handler.retry.js";
import { resolveDiscordMessageText } from "./message-text.js";
import { sendDiscordPreflightAudioTranscriptEcho } from "./preflight-audio.js";
import {
  deliverDiscordReply,
  formatDiscordReplyDeliveryFailure,
  formatDiscordReplySkip,
} from "./reply-delivery.js";
import { sanitizeDiscordFrontChannelReplyPayloads } from "./reply-safety.js";
import { resolveDiscordWebhookId } from "./sender-identity.js";

const TARGETED_ONLY_ALLOWED_MENTIONS: APIAllowedMentions = {
  parse: [AllowedMentionsTypes.User, AllowedMentionsTypes.Role],
};

function isFallbackOnlyToolWarningFinal(payload: ReplyPayload): boolean {
  if (payload.isError !== true || !isReplyPayloadNonTerminalToolErrorWarning(payload)) {
    return false;
  }
  return !resolveSendableOutboundReplyParts(payload).hasMedia;
}

type DiscordProviderDeliveryInfo = ReplyDispatchRuntimeInfo & {
  onPlatformSendDispatch: () => Promise<void>;
  assertPlatformSendAuthorized: () => void;
};

export async function processDiscordMessage(
  ctx: DiscordMessagePreflightContext,
  bufferedEdits?: DiscordHistoryEditWindow,
) {
  if (
    ctx.inboundEventKind !== "user_request" ||
    ((!ctx.isGuildMessage || ctx.historyLimit <= 0) &&
      !resolveDiscordReferencedReplyMessage(ctx.message))
  ) {
    return await processDiscordMessageWithHistory(ctx);
  }
  if (bufferedEdits) {
    return await processDiscordMessageWithHistory(ctx, bufferedEdits);
  }
  const historyEdits = createDiscordHistoryEditWindow(ctx.client, ctx.messageChannelId);
  const stop = historyEdits.subscribe();
  try {
    return await processDiscordMessageWithHistory(ctx, historyEdits);
  } finally {
    stop();
  }
}

async function processDiscordMessageWithHistory(
  ctx: DiscordMessagePreflightContext,
  historyEdits?: DiscordHistoryEditWindow,
) {
  const dispatchStartedAt = Date.now();
  const {
    cfg,
    accountId,
    token,
    runtime,
    textLimit,
    replyToMode,
    message,
    messageChannelId,
    isGuildMessage,
    isDirectMessage,
    isGroupDm,
    messageText: text,
    threadBindings,
    route,
    abortSignal,
    isPolicyCurrent,
    turnAdoptionLifecycle,
    preparedMedia: mediaList,
  } = ctx;
  if (abortSignal?.aborted || isPolicyCurrent?.() === false) {
    return;
  }
  if (!text && mediaList.length === 0) {
    logVerbose("discord: drop message " + message.id + " (empty content)");
    return;
  }

  const boundThreadId = ctx.threadBinding?.conversation?.conversationId?.trim();
  if (boundThreadId && typeof threadBindings.touchThread === "function") {
    try {
      await threadBindings.touchThread({ threadId: boundThreadId });
    } catch (error) {
      runtime.error(
        danger(
          `discord: failed to refresh thread binding activity (${boundThreadId}): ${String(error)}`,
        ),
      );
    }
    if (abortSignal?.aborted || isPolicyCurrent?.() === false) {
      return;
    }
  }
  const sourceReplyDeliveryMode = resolveChannelMessageSourceReplyDeliveryMode({
    cfg,
    ctx: {
      ChatType: isDirectMessage
        ? "direct"
        : isGroupDm
          ? "group"
          : isGuildMessage
            ? "channel"
            : undefined,
      InboundEventKind: ctx.inboundEventKind,
    },
  });
  const sourceRepliesAreToolOnly = sourceReplyDeliveryMode === "message_tool_only";
  const routedAgentConfig = resolveAgentConfig(cfg, route.agentId);
  const configuredTypingMode = routedAgentConfig?.typingMode ?? cfg.agents?.defaults?.typingMode;
  const configuredTypingInterval = cfg.agents?.defaults?.typingIntervalSeconds;
  const shouldDisableCoreTypingKeepalive =
    sourceRepliesAreToolOnly &&
    configuredTypingMode === undefined &&
    configuredTypingInterval === undefined;
  const mediaLocalRoots = getAgentScopedMediaLocalRoots(cfg, route.agentId);
  const isRoomEvent = ctx.inboundEventKind === "room_event";
  const reactions = createDiscordMessageReactionRuntime({
    ctx,
    sourceRepliesAreToolOnly,
    isRoomEvent,
  });
  const processContext = await buildDiscordMessageProcessContext({
    ctx,
    text,
    mediaList,
    historyEdits,
  });
  if (!processContext) {
    return;
  }
  const { ctxPayload, persistedSessionKey, record, replyPlan } = processContext;
  const referenced = historyEdits ? resolveDiscordReferencedReplyMessage(message) : null;
  const referenceChannel = message.messageReference?.channel_id;
  const referenceAuthor = referenced?.author;
  const replyTarget =
    referenced?.channelId === messageChannelId &&
    (!referenceChannel || referenceChannel === messageChannelId) &&
    referenced.id === ctxPayload.ReplyToId &&
    referenceAuthor
      ? referenced
      : undefined;
  let deliverTarget = replyPlan.deliverTarget;
  const sourceReplyReference = replyPlan.replyReference;
  const sourceReplyToId = sourceReplyReference.peek();
  let adoptedThreadId: string | undefined;
  let threadReplyDelivered = false;
  const currentReplyReference = () => (adoptedThreadId ? undefined : sourceReplyReference);
  const {
    replyPipeline,
    onModelSelected,
    tableMode,
    maxLinesPerMessage,
    chunkMode,
    beginQueuedDeliveryCorrelation,
    endDeliveryCorrelation,
    resolveCurrentTurnTranscriptFinalText,
    draftPreview,
    resolvedBlockStreamingEnabled,
  } = createDiscordMessageReplyRuntime({
    ctx,
    processContext,
    replyReference: { peek: () => currentReplyReference()?.peek() },
    sourceRepliesAreToolOnly,
    shouldDisableCoreTypingKeepalive,
    isRoomEvent,
    dispatchStartedAt,
    feedbackRest: reactions.feedbackRest,
    deliveryRest: reactions.deliveryRest,
  });
  const beginActiveThreadRoute = () =>
    beginDiscordActiveTurnThreadRoute(ctxPayload.SessionKey, {
      accountId,
      sourceChannelId: messageChannelId,
      sourceMessageId: message.id,
      onThreadAdopted: async (threadId) => {
        adoptedThreadId = threadId;
        deliverTarget = `channel:${threadId}`;
        await draftPreview.retarget(threadId);
      },
      onThreadReplyDelivered: () => {
        threadReplyDelivered = true;
      },
      onThreadAdoptionError: (error) => {
        logVerbose(
          `discord: failed to move active progress into adopted thread (${String(error)})`,
        );
      },
    });
  const endActiveThreadRoute = beginActiveThreadRoute();
  const { lifecycle } = draftPreview;
  const hasCompletedFinalReply = () => lifecycle.finalSucceeded || lifecycle.previewFinalized;
  const observeFinalDelivery = async () => {
    if (lifecycle.finalSucceeded) {
      return;
    }
    draftPreview.freezeProgress();
    const retainedProgress =
      threadReplyDelivered && !lifecycle.previewFinalized
        ? draftPreview.finalizeProgressDraft().catch((error: unknown) => {
            logVerbose(`discord: failed to finalize adopted thread progress (${String(error)})`);
          })
        : undefined;
    await lifecycle.observeDelivery({ visibleReplySent: true });
    await retainedProgress;
  };
  let pendingToolWarningFinal:
    | {
        payload: ReplyPayload;
        info: DiscordProviderDeliveryInfo;
        deliverySession: ReturnType<typeof getGroupThreadDeliverySession>;
      }
    | undefined;
  const reasoningLevel = await (async (): Promise<"on" | "stream" | "off"> => {
    const agentEntryDefault = resolveAgentConfig(cfg, route.agentId ?? "main")?.reasoningDefault;
    const cfgDefault = agentEntryDefault ?? cfg.agents?.defaults?.reasoningDefault;
    const configDefault: "on" | "stream" | "off" =
      cfgDefault === "on" || cfgDefault === "stream" ? cfgDefault : "off";
    if (!ctxPayload.SessionKey) {
      return configDefault;
    }
    try {
      const storePath = resolveStorePath(cfg.session?.store, { agentId: route.agentId });
      const level = (
        await getSessionEntryAsync({
          agentId: route.agentId,
          sessionKey: ctxPayload.SessionKey,
          storePath,
        })
      )?.reasoningLevel;
      if (level === "on" || level === "stream" || level === "off") {
        return level;
      }
    } catch {
      return "off";
    }
    return configDefault;
  })();
  const reasoningWindowEnabled = reasoningLevel === "stream";
  let shouldYieldDraftCommentary = async () => false;
  let turnCommentaryVisible = false;
  const progressReplyOptions: Partial<Omit<GetReplyOptions, "onBlockReply">> = {
    progressRequiresReply: draftPreview.isProgressMode ? true : undefined,
    onAssistantMessageStart: draftPreview.draftStream
      ? () => {
          if (draftPreview.handleAssistantMessageBoundary()) {
            pendingToolWarningFinal = undefined;
          }
          return false;
        }
      : undefined,
    onReasoningEnd: draftPreview.draftStream
      ? () => {
          draftPreview.resetReasoningProgress();
          return false;
        }
      : undefined,
    onQueuedFollowupAdmitted: draftPreview.draftStream
      ? () => {
          if (draftPreview.handleQueuedFollowupAdmitted()) {
            pendingToolWarningFinal = undefined;
          }
        }
      : undefined,
    onQueuedFollowupSettled: draftPreview.draftStream ? () => draftPreview.cleanup() : undefined,
    suppressDefaultToolProgressMessages:
      (sourceRepliesAreToolOnly && reactions.statusReactionsExplicitlyEnabled) ||
      draftPreview.suppressDefaultToolProgressMessages
        ? true
        : undefined,
    allowToolLifecycleWhenProgressHidden: reactions.statusReactionsEnabled ? true : undefined,
    commentaryProgressEnabled: draftPreview.isProgressMode
      ? draftPreview.commentaryProgressEnabled
      : undefined,
    progressPreambleEnabled:
      draftPreview.draftStream && draftPreview.isProgressMode ? true : undefined,
    commentaryPayloadsEnabled: draftPreview.isProgressMode
      ? draftPreview.commentaryProgressEnabled
      : undefined,
    shouldDeliverCommentaryPayloads:
      draftPreview.isProgressMode && draftPreview.commentaryProgressEnabled
        ? () => turnCommentaryVisible
        : undefined,
    reasoningPayloadsEnabled: reasoningLevel === "on",
    onVerboseProgressVisibilityAsync: async (isActive) => {
      shouldYieldDraftCommentary = isActive;
      turnCommentaryVisible = await isActive();
    },
    onNarrationUpdate: draftPreview.narrationProgressEnabled
      ? async (payload) => {
          if ((await shouldYieldDraftCommentary()) || abortSignal?.aborted) {
            return;
          }
          await draftPreview.pushNarrationProgress(payload.text);
        }
      : undefined,
    onProgressNarratorLifecycle: draftPreview.narrationProgressEnabled
      ? (progressLifecycle) => draftPreview.setProgressNarratorLifecycle(progressLifecycle)
      : undefined,
    isProgressDraftVisible: draftPreview.narrationProgressEnabled
      ? () => draftPreview.isProgressDraftVisible
      : undefined,
    narrationHideCommandText: draftPreview.narrationHideCommandText ? true : undefined,
    onReasoningStream: async (payload) => {
      if (payload?.requiresReasoningProgressOptIn === true && !reasoningWindowEnabled) {
        return false;
      }
      await reactions.controller.setThinking();
      return await draftPreview.pushReasoningProgress(payload?.text, {
        snapshot: payload?.isReasoningSnapshot === true,
      });
    },
    streamReasoningInNonStreamModes: reasoningWindowEnabled,
    onToolStart: async (payload) => {
      if (abortSignal?.aborted) {
        return false;
      }
      await reactions.controller.setTool(payload.name);
      return await draftPreview.pushToolEvent(payload);
    },
    onItemEvent: async (payload) => {
      if (
        abortSignal?.aborted ||
        (payload.kind === "preamble" && (await shouldYieldDraftCommentary()))
      ) {
        return undefined;
      }
      return await draftPreview.pushItemEvent(payload);
    },
    onPlanUpdate: draftPreview.canStreamDraft
      ? async (payload) => {
          if (payload.phase === "update") {
            return await draftPreview.pushPlanProgress(payload.steps, {
              explanation: payload.explanation,
              explanationFormat: payload.explanationFormat,
            });
          }
          return false;
        }
      : undefined,
    onApprovalEvent: async (payload) => {
      return await draftPreview.pushApprovalEvent(payload);
    },
    onCompactionStart: async () => {
      if (!abortSignal?.aborted) {
        await reactions.controller.setCompacting();
      }
      return false;
    },
    onCompactionEnd: async () => {
      if (!abortSignal?.aborted) {
        reactions.controller.cancelPending();
        await reactions.controller.setThinking();
      }
      return false;
    },
  };
  let replyLifecycleStarted = false;
  const onDiscordReplyStart = async () => {
    if (abortSignal?.aborted) {
      return;
    }
    replyLifecycleStarted = true;
    await replyPipeline.typingCallbacks?.onReplyStart();
    await reactions.controller.setThinking();
  };

  const deliverDiscordPayload = async (
    incomingPayload: ReplyPayload,
    info: DiscordProviderDeliveryInfo,
    options?: {
      allowFallbackOnlyToolWarning?: boolean;
      deliverySession?: ReturnType<typeof getGroupThreadDeliverySession>;
    },
  ) => {
    const logSkippedDelivery = (reason: Parameters<typeof formatDiscordReplySkip>[0]["reason"]) =>
      logVerbose(
        formatDiscordReplySkip({
          kind: info.kind,
          reason,
          target: deliverTarget,
          sessionKey: ctxPayload.SessionKey,
        }),
      );
    if (abortSignal?.aborted) {
      logSkippedDelivery("aborted before delivery");
      return { visibleReplySent: false };
    }
    const deliverySession = options?.deliverySession ?? getGroupThreadDeliverySession();
    const deliveryOptions = {
      cfg,
      token,
      accountId,
      rest: reactions.deliveryRest,
      replyToMode,
      textLimit,
      maxLinesPerMessage,
      tableMode,
      chunkMode,
      sessionKey: deliverySession?.sessionKey ?? ctxPayload.SessionKey,
      threadBindings,
      mediaLocalRoots: deliverySession
        ? getAgentScopedMediaLocalRoots(cfg, deliverySession.agentId)
        : mediaLocalRoots,
      bindPendingFinalDelivery: info.bindPendingFinalDelivery,
      onPlatformSendDispatch: info.onPlatformSendDispatch,
      assertPlatformSendAuthorized: info.assertPlatformSendAuthorized,
    };
    let payload = incomingPayload;
    if (info.participant && (payload.text || payload.mediaUrl || payload.mediaUrls?.length)) {
      payload = {
        ...payload,
        text: formatDiscordGroupThreadReply(payload.text ?? "", info.participant),
      };
    }
    const isFinal = info.kind === "final";
    const isStatusNotice = isReplyPayloadStatusNotice(payload);
    if (payload.isReasoning) {
      const raw = (payload.text ?? "").trim();
      const body = raw.startsWith("Reasoning:\n") ? raw.slice("Reasoning:\n".length).trim() : raw;
      if (!body) {
        return { visibleReplySent: false };
      }
      const chunkLimit = Math.max(256, Math.min(textLimit, 2000) - 8);
      const chunks = chunkDiscordTextWithMode(body, {
        maxChars: chunkLimit,
        maxLines: maxLinesPerMessage,
        chunkMode,
      });
      const replies = (chunks.length ? chunks : [body])
        .map((chunk) => formatDiscordReasoningQuote(chunk))
        .filter((quote): quote is string => Boolean(quote))
        .map((quote) => Object.assign({}, payload, { text: quote, isReasoning: undefined }));
      if (!replies.length) {
        return { visibleReplySent: false };
      }
      const result = await deliverDiscordReply({
        ...deliveryOptions,
        replies,
        target: deliverTarget,
        replyToId: currentReplyReference()?.use(),
        kind: "block",
      });
      if (result.visibleReplySent) {
        sourceReplyReference.markSent();
      }
      return result;
    }
    if (
      isFinal &&
      !options?.allowFallbackOnlyToolWarning &&
      isFallbackOnlyToolWarningFinal(payload)
    ) {
      if (!hasCompletedFinalReply() && (!lifecycle.finalStarted || lifecycle.finalFailed)) {
        pendingToolWarningFinal = { payload, info, deliverySession };
      }
      return { visibleReplySent: false };
    }
    if (isFinal) {
      draftPreview.freezeProgress();
    }
    const finalText =
      isFinal && !ctxPayload.GroupThread && typeof payload.text === "string"
        ? await resolveTranscriptBackedChannelFinalText({
            payload,
            finalText: payload.text,
            resolveCandidateText: resolveCurrentTurnTranscriptFinalText,
          })
        : payload.text;
    const effectivePayload = finalText !== payload.text ? { ...payload, text: finalText } : payload;
    const [deliverablePayload] = sanitizeDiscordFrontChannelReplyPayloads([effectivePayload], {
      kind: info.kind,
    });
    if (!deliverablePayload) {
      logSkippedDelivery("internal-only payload");
      return { visibleReplySent: false };
    }
    if (!isStatusNotice && (await draftPreview.adoptProgressDraft(deliverablePayload, info))) {
      sourceReplyReference.markSent();
      return { visibleReplySent: true };
    }
    if (isFinal && !replyLifecycleStarted && !isRoomEvent && configuredTypingMode !== "never") {
      await onDiscordReplyStart();
    }
    const draftStream = draftPreview.draftStream;
    if (
      draftStream &&
      draftPreview.isProgressMode &&
      info.kind === "block" &&
      !deliverablePayload.isCommentary &&
      !isStatusNotice &&
      !resolveSendableOutboundReplyParts(deliverablePayload).hasMedia &&
      !deliverablePayload.isError
    ) {
      return { visibleReplySent: false };
    }
    let deliveryResult: LivePreviewDeliveryResult = { visibleReplySent: false };
    await lifecycle.deliver({
      kind: info.kind,
      payload: deliverablePayload,
      isError: deliverablePayload.isError === true,
      deliverNormally: async () => {
        if (abortSignal?.aborted) {
          logSkippedDelivery("aborted before delivery");
          return deliveryResult;
        }
        const freshPreviewFinal =
          draftStream && isFinal && !draftPreview.isProgressMode && !deliverablePayload.isError;
        const ttsSupplement = freshPreviewFinal
          ? getReplyPayloadTtsSupplement(deliverablePayload)
          : undefined;
        const finalPayload =
          ttsSupplement &&
          ttsSupplement.visibleTextAlreadyDelivered !== true &&
          !deliverablePayload.text?.trim()
            ? { ...deliverablePayload, text: ttsSupplement.spokenText }
            : deliverablePayload;
        const allowedMentions =
          freshPreviewFinal && discordTextHasBroadcastMention(finalPayload.text ?? "")
            ? TARGETED_ONLY_ALLOWED_MENTIONS
            : undefined;
        const reference = currentReplyReference();
        deliveryResult = await deliverDiscordReply({
          ...deliveryOptions,
          replies: [finalPayload],
          target: deliverTarget,
          replyToId: reference && (isStatusNotice ? sourceReplyToId : reference.use()),
          allowedMentions,
          kind: info.kind,
        });
        return deliveryResult;
      },
      onNormalDelivered: isStatusNotice ? undefined : () => sourceReplyReference.markSent(),
    });
    return deliveryResult;
  };
  const onDiscordDeliveryError = (err: unknown, info: { kind: string }) => {
    if (info.kind === "final") {
      lifecycle.observeFailure();
    }
    runtime.error(
      danger(
        formatDiscordReplyDeliveryFailure({
          kind: info.kind,
          err,
          target: deliverTarget,
          sessionKey: ctxPayload.SessionKey,
        }),
      ),
    );
  };
  type DispatchResult = Extract<
    Awaited<ReturnType<typeof dispatchChannelInboundTurn>>,
    { dispatched: true }
  >["dispatchResult"];
  let dispatchResult: DispatchResult | null = null;
  let dispatchError = false;
  let dispatchAborted = false;
  const deliverPendingToolWarningFinalIfNeeded = async () => {
    if (!pendingToolWarningFinal || hasCompletedFinalReply() || abortSignal?.aborted) {
      return undefined;
    }
    const pending = pendingToolWarningFinal;
    pendingToolWarningFinal = undefined;
    try {
      return await deliverDiscordPayload(pending.payload, pending.info, {
        allowFallbackOnlyToolWarning: true,
        deliverySession: pending.deliverySession,
      });
    } catch (err) {
      dispatchError = true;
      onDiscordDeliveryError(err, pending.info);
      return { visibleReplySent: false };
    }
  };
  const titles =
    replyPlan.onMediaTitleSource &&
    resolveGlobalSingleton(
      Symbol.for("openclaw.inboundMediaTitles"),
      () => new WeakMap<object, (source: string) => void>(),
    );
  try {
    if (abortSignal?.aborted || isPolicyCurrent?.() === false) {
      dispatchAborted = true;
      return;
    }
    if (
      replyPlan.onMediaTitleSource &&
      !resolveDiscordMessageSnapshots(message).length &&
      !resolveDiscordReferencedForwardMessage(message) &&
      !mediaList.some((item) => item.forwarded)
    ) {
      titles?.set(ctxPayload, replyPlan.onMediaTitleSource);
    }
    const dispatchTrackedTurn: typeof dispatchChannelInboundTurn = (input) =>
      withDiscordReactionTracking(reactions.bindTrackedReaction, () =>
        dispatchChannelInboundTurn(input),
      );
    const preparedResult = await dispatchTrackedTurn({
      cfg,
      channel: "discord",
      accountId: route.accountId,
      outboundEchoSourceId: resolveDiscordWebhookId(message) ?? undefined,
      route: { agentId: route.agentId, sessionKey: persistedSessionKey },
      ctxPayload,
      afterRecord: async () => {
        reactions.queueInitialAckReactionAfterRecord();
        if (ctx.preflightAudioTranscript && !abortSignal?.aborted) {
          await sendDiscordPreflightAudioTranscriptEcho({
            transcript: ctx.preflightAudioTranscript,
            cfg,
            accountId: route.accountId,
            originatingTo: deliverTarget,
            messageThreadId: ctx.threadChannel?.id ?? replyPlan.autoThreadContext?.createdThreadId,
          });
        }
      },
      sessionInitRetry: {
        delaysMs: [250, 1_000, 2_500],
        signal: abortSignal,
        sleep: sleepWithAbort,
      },
      dispatcherOptions: {
        ...replyPipeline,
        humanDelay: resolveHumanDelayConfig(cfg, route.agentId),
        beforeDeliver: createDiscordBeforePayloadDelivery({
          abortSignal,
          getDeliverTarget: () => deliverTarget,
          sessionKey: ctxPayload.SessionKey,
          draftPreview,
          isFallbackOnlyToolWarningFinal,
        }),
        onReplyStart: onDiscordReplyStart,
        onFreshSettledDelivery: deliverPendingToolWarningFinalIfNeeded,
      },
      delivery: {
        deliverWithProviderMessageSending: deliverDiscordPayload,
        onError: onDiscordDeliveryError,
      },
      record,
      history: isRoomEvent
        ? undefined
        : {
            isGroup: isGuildMessage,
            historyKey: messageChannelId,
            historyMap: ctx.guildHistories,
            capturedEntries: processContext.capturedHistory,
            limit: ctx.historyLimit,
          },
      replyOptions: {
        pendingGroupHistory: historyEdits?.replyOptions(ctxPayload, ctx.historyLimit, replyTarget),
        groupThreadReplyFormatter: formatDiscordGroupThreadReply,
        ...(turnAdoptionLifecycle
          ? {
              turnAdoptionLifecycle: {
                ...bindIngressLifecycleToReplyOptions(turnAdoptionLifecycle).turnAdoptionLifecycle,
                queuedMessage:
                  isDirectMessage &&
                  !isRoomEvent &&
                  !ctx.hasControlCommand &&
                  ctx.preflightAudioTranscript === undefined &&
                  (ctx.sourceMessageIds?.length ?? 1) === 1
                    ? {
                        original: text.trim(),
                        read: async (signal) => {
                          const { rest } = createDiscordRestClient({
                            cfg,
                            accountId,
                            token,
                            signal,
                          });
                          const latest = await getChannelMessage(
                            rest,
                            messageChannelId,
                            message.id,
                          );
                          if (
                            latest.id !== message.id ||
                            latest.channel_id !== messageChannelId ||
                            latest.author?.id !== message.author?.id ||
                            typeof latest.content !== "string" ||
                            latest.edited_timestamp === message.rawData.edited_timestamp
                          ) {
                            return undefined;
                          }
                          return resolveDiscordMessageText(
                            new Message(ctx.client, {
                              ...message.rawData,
                              content: latest.content,
                              mentions: latest.mentions,
                              embeds: latest.embeds,
                              components: latest.components,
                            }),
                            { includeForwarded: true },
                          ).trim();
                        },
                      }
                    : undefined,
              },
            }
          : {}),
        abortSignal,
        skillFilter: ctx.channelConfig?.skills,
        sourceReplyDeliveryMode,
        queuedOriginReply: sourceReplyToId
          ? {
              source: "implicit",
              replyToId: sourceReplyToId,
              mode: replyToMode === "all" ? "all" : "first",
            }
          : undefined,
        typingKeepalive: shouldDisableCoreTypingKeepalive ? false : undefined,
        queuedDeliveryCorrelations: [
          ...(isRoomEvent ? [{ begin: beginQueuedDeliveryCorrelation }] : []),
          {
            begin: () => {
              endActiveThreadRoute();
              return beginActiveThreadRoute();
            },
          },
        ],
        suppressTyping: isRoomEvent ? true : undefined,
        allowProgressCallbacksWhenSourceDeliverySuppressed:
          sourceRepliesAreToolOnly && draftPreview.draftStream && draftPreview.isProgressMode
            ? true
            : undefined,
        disableBlockStreaming: sourceRepliesAreToolOnly
          ? true
          : (draftPreview.disableBlockStreamingForDraft ??
            (typeof resolvedBlockStreamingEnabled === "boolean"
              ? !resolvedBlockStreamingEnabled
              : undefined)),
        onPartialReply:
          draftPreview.draftStream && !draftPreview.isProgressMode
            ? (payload) => draftPreview.updateFromPartial(payload.text)
            : undefined,
        ...progressReplyOptions,
        onObservedReplyDelivery: observeFinalDelivery,
        onModelSelected,
      },
    });
    if (!preparedResult.dispatched) {
      return;
    }
    dispatchResult = preparedResult.dispatchResult;
    if (abortSignal?.aborted) {
      dispatchAborted = true;
      return;
    }
    if (threadReplyDelivered) {
      await observeFinalDelivery();
    }
  } catch (err) {
    if (abortSignal?.aborted) {
      dispatchAborted = true;
      return;
    }
    dispatchError = true;
    const conflictOutcome = await completeDiscordSessionConflict(
      err,
      sourceReplyDeliveryMode,
      (payload, info) =>
        deliverDiscordPayload(payload, {
          ...info,
          onPlatformSendDispatch: () => Promise.resolve(),
          assertPlatformSendAuthorized: () => undefined,
        }),
      onDiscordDeliveryError,
    );
    if (conflictOutcome) {
      runtime.error(
        `discord: reply session init conflict exhausted; terminal notice ${conflictOutcome} ` +
          `(sourceReplyDeliveryMode=${sourceReplyDeliveryMode}, message=${message.id}, session=${persistedSessionKey})`,
      );
      return;
    }
    throw err;
  } finally {
    titles?.delete(ctxPayload);
    endActiveThreadRoute();
    endDeliveryCorrelation();
    dispatchError ||= readAgentRunTerminalOutcome(dispatchResult) === "failed";
    const finalReceipt = dispatchResult?.settledReceipt?.counts.final;
    const finalDeliveryFailed =
      (finalReceipt?.failedBeforeSend ?? 0) + (finalReceipt?.failedAfterSend ?? 0) > 0;
    await draftPreview.cleanup({ failed: finalDeliveryFailed || dispatchError });
    await reactions.finish({
      dispatchAborted,
      dispatchError,
      finalDeliveryFailed,
      joinedActiveRun:
        dispatchResult?.deferredToActiveRun === "steer" &&
        dispatchResult.sendPolicyDenied !== true &&
        dispatchResult.sourceReplyDeliveryMode !== "message_tool_only",
    });
  }
}
