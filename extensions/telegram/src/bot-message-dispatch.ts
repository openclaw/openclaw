import { resolveAgentDir } from "openclaw/plugin-sdk/agent-runtime";
import {
  formatMediaPlaceholderText,
  isChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { resolveChannelMessageSourceReplyDeliveryMode } from "openclaw/plugin-sdk/channel-outbound";
import { runInDetachedAsyncContext } from "openclaw/plugin-sdk/concurrency-runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-runtime";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import {
  generateConversationLabel as generateTopicLabel,
  hasReplyRestartResume,
  resolveChunkMode,
} from "openclaw/plugin-sdk/reply-dispatch-runtime";
import { readReplyInputLane } from "openclaw/plugin-sdk/reply-reference";
import { resolveAgentIdFromSessionKey } from "openclaw/plugin-sdk/routing";
import { createSubsystemLogger, danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  getSessionEntryAsync,
  readRecentUserAssistantTextForSession,
  recordSessionMetaFromInbound,
} from "openclaw/plugin-sdk/session-store-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { runAuthorizedTelegramRequest } from "./account-throttler.js";
import { resolveAutoTopicLabelConfig } from "./auto-topic-label-config.js";
import type { TelegramMessageContext } from "./bot-message-context.js";
import { resolveDispatchTelegramContext } from "./bot-message-dispatch-context.js";
import {
  createDeliveryState,
  deliverFallback,
  finalizePendingAnswerBlockDraft,
} from "./bot-message-dispatch-delivery.js";
import { cleanupDrafts, createDraftState } from "./bot-message-dispatch-draft.js";
import { createProgressState, settleTelegramReplyNotice } from "./bot-message-dispatch-progress.js";
import { createReplyState, shouldReportTelegramError } from "./bot-message-dispatch-reply.js";
import {
  createFreshTelegramSessionEntryLoader,
  resolveTelegramReasoningLevel,
} from "./bot-message-dispatch-session.js";
import { runTelegramDispatchTurn } from "./bot-message-dispatch-turn.js";
import type {
  DispatchTelegramMessageParams,
  TelegramDispatchTurn,
  TelegramDispatchResult,
} from "./bot-message-dispatch.types.js";
import { isTelegramSharedCard } from "./bot/body-helpers.js";
import { getTelegramTextParts, resolveTelegramReplyId } from "./bot/helpers.js";
import {
  addTelegramNativeQuoteCandidate,
  buildTelegramNativeQuoteCandidate,
  type TelegramNativeQuoteCandidateByMessageId,
} from "./bot/native-quote.js";
import { resolveTelegramRichMessages, resolveTelegramTableMode } from "./rich-messages-config.js";
import { cacheSticker, describeStickerImage } from "./sticker-cache.js";
import { resolveStickerVisionSupport } from "./sticker-vision.js";
import {
  peekTopicName,
  resolveTelegramTopicNameCacheScope,
  updateTopicName,
} from "./topic-name-cache.js";

const EMPTY_RESPONSE_FALLBACK = "No response generated. Please try again.";
const TOPIC_LABEL_REFINE_AFTER = 6;
const dmTopicEdits = new KeyedAsyncQueue();
const silentReplyDispatchLogger = createSubsystemLogger("telegram/silent-reply-dispatch");

function includeStickerDescription(params: {
  body: string | undefined;
  formattedDescription: string;
}): string {
  if (!params.body?.trim()) {
    return params.formattedDescription;
  }
  if (params.body.includes(params.formattedDescription)) {
    return params.body;
  }
  return `${params.formattedDescription}\n${params.body}`;
}

async function prepareTelegramSticker(params: {
  cfg: DispatchTelegramMessageParams["cfg"];
  context: TelegramMessageContext;
}) {
  const { context } = params;
  const sticker = context.ctxPayload.Sticker;
  const stickerFact = context.ctxPayload.media?.find((media) => media.kind === "sticker");
  const stickerPath =
    stickerFact?.path ??
    (!stickerFact && context.ctxPayload.StickerMediaIncluded
      ? context.ctxPayload.media?.[0]?.path
      : undefined);
  if (!sticker?.fileId || !sticker.fileUniqueId || !stickerPath) {
    return;
  }
  const agentDir = resolveAgentDir(params.cfg, context.route.agentId);
  const stickerSupportsVision = await resolveStickerVisionSupport({
    cfg: params.cfg,
    agentId: context.route.agentId,
  });
  const description =
    sticker.cachedDescription ||
    (await describeStickerImage({
      imagePath: stickerPath,
      cfg: params.cfg,
      agentDir,
      agentId: context.route.agentId,
    }));
  if (!description) {
    return;
  }
  const stickerContext = [sticker.emoji, sticker.setName ? `from "${sticker.setName}"` : null]
    .filter(Boolean)
    .join(" ");
  const formattedDescription = `[Sticker${stickerContext ? ` ${stickerContext}` : ""}] ${description}`;
  sticker.cachedDescription = description;
  if (!stickerSupportsVision) {
    context.ctxPayload.Body = includeStickerDescription({
      body: context.ctxPayload.Body,
      formattedDescription,
    });
    context.ctxPayload.agentText = includeStickerDescription({
      body: context.ctxPayload.agentText ?? context.ctxPayload.BodyForAgent,
      formattedDescription,
    });
    context.ctxPayload.BodyForAgent = context.ctxPayload.agentText;
    context.ctxPayload.SkipStickerMediaUnderstanding = true;
  }
  await cacheSticker({
    fileId: sticker.fileId,
    fileUniqueId: sticker.fileUniqueId,
    emoji: sticker.emoji,
    setName: sticker.setName,
    description,
    cachedAt: new Date().toISOString(),
    receivedFrom: context.ctxPayload.From,
  });
  logVerbose(`telegram: cached sticker description for ${sticker.fileUniqueId}`);
}

export const dispatchTelegramMessage = async (
  dispatchParams: DispatchTelegramMessageParams,
): Promise<TelegramDispatchResult> => {
  const {
    context,
    bot,
    cfg,
    runtime,
    replyToMode,
    telegramCfg,
    retryDispatchErrors = false,
    suppressFailureFallback = false,
    turnAdoptionLifecycle,
  } = dispatchParams;
  const dispatchStartedAt = Date.now();
  const dispatchContext = await resolveDispatchTelegramContext({ context });
  const loadFreshSessionEntry = createFreshTelegramSessionEntryLoader({ cfg });
  const isRoomEvent = dispatchContext.ctxPayload.InboundEventKind === "room_event";
  const statusReactionController = isRoomEvent ? null : dispatchContext.statusReactionController;
  const finalizeStatus = async (outcome: "done" | "error" | "cancelled") => {
    if (!statusReactionController) {
      return;
    }
    if (outcome === "done") {
      await statusReactionController.setDone();
    } else if (outcome === "error") {
      await statusReactionController.setError();
    }
    await statusReactionController.restoreInitial();
  };
  const finalizeStatusInBackground = (outcome: "done" | "error" | "cancelled", label: string) => {
    void finalizeStatus(outcome).catch((err: unknown) => {
      logVerbose(`telegram: status reaction ${label} failed: ${String(err)}`);
    });
  };
  const richMessagesParams = {
    cfg,
    accountId: dispatchContext.route.accountId,
    accountConfig: telegramCfg,
  };
  const richMessages = resolveTelegramRichMessages(richMessagesParams);
  const tableMode = resolveTelegramTableMode(richMessagesParams);
  const resolvedReasoningLevel = await resolveTelegramReasoningLevel({
    cfg,
    sessionKey: dispatchContext.ctxPayload.SessionKey,
    agentId: dispatchContext.route.agentId,
    loadFreshSessionEntry,
  });
  const rawReplyQuoteText =
    dispatchContext.ctxPayload.ReplyToIsQuote &&
    typeof dispatchContext.ctxPayload.ReplyToQuoteText === "string"
      ? dispatchContext.ctxPayload.ReplyToQuoteText
      : undefined;
  const replyQuoteText = dispatchContext.ctxPayload.ReplyToIsQuote
    ? rawReplyQuoteText?.trim()
      ? rawReplyQuoteText
      : dispatchContext.ctxPayload.ReplyToBody?.trim() || undefined
    : undefined;
  const replyQuoteMessageId =
    replyQuoteText && !dispatchContext.ctxPayload.ReplyToIsExternal
      ? resolveTelegramReplyId(dispatchContext.ctxPayload.ReplyToId)
      : undefined;
  const replyQuotePosition =
    typeof dispatchContext.ctxPayload.ReplyToQuotePosition === "number"
      ? dispatchContext.ctxPayload.ReplyToQuotePosition
      : undefined;
  const replyQuoteEntities = Array.isArray(dispatchContext.ctxPayload.ReplyToQuoteEntities)
    ? dispatchContext.ctxPayload.ReplyToQuoteEntities
    : undefined;
  const replyQuoteTargetsBotMessage = dispatchContext.msg.reply_to_message?.from?.is_bot === true;
  const replyQuoteByMessageId: TelegramNativeQuoteCandidateByMessageId = {};
  if (replyToMode !== "off") {
    if (replyQuoteText && replyQuoteMessageId != null) {
      addTelegramNativeQuoteCandidate(replyQuoteByMessageId, replyQuoteMessageId, {
        text: replyQuoteText,
        ...(replyQuotePosition !== undefined ? { position: replyQuotePosition } : {}),
        ...(replyQuoteEntities ? { entities: replyQuoteEntities } : {}),
      });
    }
    addTelegramNativeQuoteCandidate(
      replyQuoteByMessageId,
      dispatchContext.ctxPayload.MessageSid ?? dispatchContext.msg.message_id,
      isTelegramSharedCard(dispatchContext.msg)
        ? undefined
        : buildTelegramNativeQuoteCandidate(getTelegramTextParts(dispatchContext.msg)),
    );
    if (
      !dispatchContext.ctxPayload.ReplyToIsExternal &&
      typeof dispatchContext.ctxPayload.ReplyToQuoteSourceText === "string"
    ) {
      addTelegramNativeQuoteCandidate(
        replyQuoteByMessageId,
        dispatchContext.ctxPayload.ReplyToId,
        buildTelegramNativeQuoteCandidate({
          text: dispatchContext.ctxPayload.ReplyToQuoteSourceText,
          entities: Array.isArray(dispatchContext.ctxPayload.ReplyToQuoteSourceEntities)
            ? dispatchContext.ctxPayload.ReplyToQuoteSourceEntities
            : undefined,
        }),
      );
    }
  }
  const draftReplyToMessageId =
    replyToMode !== "off" && typeof dispatchContext.msg.message_id === "number"
      ? replyQuoteTargetsBotMessage
        ? dispatchContext.msg.message_id
        : (replyQuoteMessageId ?? dispatchContext.msg.message_id)
      : undefined;
  const hookRunner = getGlobalHookRunner();
  const allowProviderPreview =
    !dispatchContext.ctxPayload.GroupThread &&
    !(
      (hookRunner?.hasHooks("reply_payload_sending") ?? false) ||
      (hookRunner?.hasHooks("message_sending") ?? false)
    );
  const isDispatchSuperseded = () => turnAdoptionLifecycle?.abortSignal?.aborted === true;
  const turnConfig = {
    ...dispatchParams,
    draftReplyToMessageId,
    replyQuoteByMessageId,
    replyQuoteEntities,
    replyQuoteMessageId,
    replyQuotePosition,
    replyQuoteText,
    allowProviderPreview,
    chunkMode: resolveChunkMode(cfg, "telegram", dispatchContext.route.accountId),
    context: dispatchContext,
    dispatchStartedAt,
    isSuperseded: isDispatchSuperseded,
    loadFreshSessionEntry,
    mediaLocalRoots: getAgentScopedMediaLocalRoots(cfg, dispatchContext.route.agentId),
    resolvedReasoningLevel,
    richMessages,
    statusReactionController,
    tableMode,
  };
  const draftState = createDraftState(turnConfig);
  const progressState = createProgressState(turnConfig, draftState, () => turn);
  const deliveryState = createDeliveryState({ ...turnConfig, lanes: draftState.lanes }, () => turn);
  let restartResumeSaved = false;
  const turn: TelegramDispatchTurn = {
    ...turnConfig,
    ...draftState,
    ...progressState,
    ...deliveryState,
    ...createReplyState(),
    finalDispatchClaimed: false,
    noVisibleReplyFallbackEligible: false,
    suppressSilentReplyFallback: false,
    hadErrorReplyFailureOrSkip: false,
    onRestartResumeSaved: async (signal) => {
      if (restartResumeSaved) {
        return;
      }
      restartResumeSaved = true;
      if (
        isRoomEvent ||
        turn.isSuperseded() ||
        turn.sendPolicyDenied ||
        turn.suppressSilentReplyFallback ||
        turn.previewLifecycle.finalSuppressed ||
        turn.finalHandoff !== undefined
      ) {
        return;
      }
      const visible =
        turn.finalDeliveryError != null
          ? turn.deliveryState.snapshot().failedNonSilent > 0
          : !turn.finalDispatchClaimed &&
            !turn.previewLifecycle.finalDelivered &&
            resolveChannelMessageSourceReplyDeliveryMode({
              cfg,
              ctx: dispatchContext.ctxPayload,
            }) === "automatic" &&
            shouldReportTelegramError(turn, "restart resume");
      if (!visible) {
        return;
      }
      turn.progressCompositor.cancel();
      await turn.draftEventQueue;
      if (!signal?.aborted) {
        await runAuthorizedTelegramRequest(signal && (() => signal.throwIfAborted()), () =>
          settleTelegramReplyNotice(turn, true),
        );
      }
    },
  };

  let topicSession:
    | {
        topicNameScope: string;
        initialTopic: Awaited<ReturnType<typeof peekTopicName>>;
        entry: Awaited<ReturnType<typeof getSessionEntryAsync>>;
        prepared?: Parameters<typeof recordSessionMetaFromInbound>[0]["expectedOccurrence"];
        sessionKey: string;
      }
    | undefined;
  let turnDispatched: boolean | undefined;
  const isDmTopic =
    !dispatchContext.isGroup &&
    dispatchContext.threadSpec.scope === "dm" &&
    dispatchContext.threadSpec.id != null;
  await prepareTelegramSticker({ cfg, context: dispatchContext });
  const autoTopicConfig =
    isDmTopic &&
    !dispatchContext.ctxPayload.CommandSource &&
    resolveAutoTopicLabelConfig(
      dispatchContext.groupConfig && "autoTopicLabel" in dispatchContext.groupConfig
        ? dispatchContext.groupConfig.autoTopicLabel
        : undefined,
      telegramCfg.autoTopicLabel,
    );
  const captureTopicSession = async () => {
    try {
      const sessionKey = dispatchContext.ctxPayload.SessionKey;
      if (sessionKey) {
        const scope = resolveTelegramTopicNameCacheScope({
          cfg,
          accountId: dispatchContext.accountId,
          direct: true,
        });
        const [entry, initialTopic] = await Promise.all([
          getSessionEntryAsync({
            storePath: context.turn.storePath,
            sessionKey,
            readConsistency: "latest",
          }),
          peekTopicName(dispatchContext.chatId, dispatchContext.threadSpec.id!, scope),
        ]);
        topicSession = { entry, initialTopic, topicNameScope: scope, sessionKey };
      } else {
        logVerbose("auto-topic-label: SessionKey is absent, skipping first-turn detection");
      }
    } catch (err) {
      logVerbose(`auto-topic-label: session store error: ${String(err)}`);
    }
  };
  loadFreshSessionEntry.clear();
  if (isDispatchSuperseded()) {
    finalizeStatusInBackground("cancelled", "cancelled finalize");
    return { kind: "completed" };
  }
  if (statusReactionController && !isRoomEvent) {
    void statusReactionController.setThinking();
  }
  try {
    turnDispatched = await runTelegramDispatchTurn(
      turn,
      autoTopicConfig
        ? {
            afterRecord: captureTopicSession,
            onSessionPrepared: ({ sessionKey, sessionId, lifecycleRevision }) => {
              if (topicSession && sessionKey === topicSession.sessionKey) {
                topicSession.prepared = { sessionId, lifecycleRevision };
              }
            },
          }
        : undefined,
    );
  } catch (err) {
    turn.previewLifecycle.observeFailure(
      isChannelPartialDeliveryError(err) ? err.deliveryResult : undefined,
    );
    if (turn.finalHandoff === "delivery-queue" && err === turn.finalDeliveryError) {
      logVerbose(`telegram: final reply queued for recovery after flood refusal: ${String(err)}`);
    } else {
      turn.dispatchError = err;
      runtime.error?.(danger(`telegram dispatch failed: ${String(err)}`));
    }
  } finally {
    turn.progressCompositor.cancel();
    await turn.draftEventQueue;
    try {
      await finalizePendingAnswerBlockDraft(turn);
    } catch (err) {
      turn.dispatchError ??= err;
      turn.previewLifecycle.observeFailure(
        isChannelPartialDeliveryError(err) ? err.deliveryResult : undefined,
      );
      runtime.error?.(danger(`telegram terminal block delivery failed: ${String(err)}`));
    }
    await cleanupDrafts(turn, isDispatchSuperseded());
  }
  const dispatchWasSuperseded = isDispatchSuperseded();
  if (turnDispatched === false) {
    finalizeStatusInBackground("cancelled", "skipped finalize");
    return { kind: "completed" };
  }
  if (dispatchWasSuperseded) {
    if (statusReactionController) {
      finalizeStatusInBackground("done", "finalize");
    }
    return { kind: "completed" };
  }

  const adoptionFailure = readReplyInputLane(turnAdoptionLifecycle)?.adoptionFailure;
  if (adoptionFailure) {
    finalizeStatusInBackground("cancelled", "input adoption");
    return { kind: "failed-retryable", error: adoptionFailure.error };
  }
  const deliveryError = turn.dispatchError ?? turn.finalDeliveryError;
  if (
    restartResumeSaved ||
    (deliveryError != null &&
      (await hasReplyRestartResume(
        deliveryError,
        turn.restartResumeTarget,
        turn.transcriptMirrorRunId,
      )))
  ) {
    await turn.onRestartResumeSaved();
    finalizeStatusInBackground("cancelled", "restart resume");
    return { kind: "completed" };
  }
  let deliverySummary = turn.deliveryState.snapshot();
  if (!turn.sendPolicyDenied && deliverySummary.failedNonSilent > 0) {
    await settleTelegramReplyNotice(turn, false);
    deliverySummary = turn.deliveryState.snapshot();
  }
  let sentFallback = false;
  const terminalFailure = turn.dispatchError || turn.agentRunFailed;
  const shouldSendFailureFallback =
    !isRoomEvent &&
    !turn.previewLifecycle.finalSuppressed &&
    !turn.sendPolicyDenied &&
    !turn.finalDispatchClaimed &&
    (!suppressFailureFallback || turn.agentRunFailed) &&
    !turn.previewLifecycle.finalDelivered &&
    (terminalFailure ||
      (turn.finalHandoff === undefined &&
        (deliverySummary.failedNonSilent > 0 ||
          (deliverySummary.skippedNonSilent > 0 && !turn.suppressSilentReplyFallback))));
  if (shouldSendFailureFallback) {
    const fallbackText = terminalFailure
      ? "Something went wrong while processing your request. Please try again."
      : EMPTY_RESPONSE_FALLBACK;
    const result = await deliverFallback(
      turn,
      { text: fallbackText },
      telegramCfg.silentErrorReplies === true &&
        Boolean(terminalFailure || turn.hadErrorReplyFailureOrSkip),
    );
    sentFallback = result.delivered;
  }

  if (
    !sentFallback &&
    !turn.previewLifecycle.finalSuppressed &&
    !turn.sendPolicyDenied &&
    !turn.dispatchError &&
    !deliverySummary.delivered &&
    !turn.suppressSilentReplyFallback &&
    !turn.finalDispatchClaimed &&
    turn.finalHandoff === undefined &&
    turn.noVisibleReplyFallbackEligible
  ) {
    sentFallback = (await deliverFallback(turn, { text: EMPTY_RESPONSE_FALLBACK }, false))
      .delivered;
    silentReplyDispatchLogger.debug("telegram recovered eligible turn without visible response", {
      hasSessionKey: Boolean(dispatchContext.ctxPayload.SessionKey),
      hasChatId: dispatchContext.chatId != null,
      finalDispatchClaimed: turn.finalDispatchClaimed,
      sentFallback,
    });
  }

  const intentionalNoResponse =
    turn.previewLifecycle.finalSuppressed ||
    turn.sendPolicyDenied ||
    turn.suppressSilentReplyFallback;
  const hasFinalResponse =
    intentionalNoResponse ||
    turn.previewLifecycle.finalDelivered ||
    turn.finalHandoff !== undefined ||
    sentFallback;
  const hasVisibleResponse = deliverySummary.delivered || sentFallback;
  const deliveryFailureWithoutFinalResponse =
    !intentionalNoResponse &&
    !turn.previewLifecycle.finalDelivered &&
    turn.finalHandoff === undefined &&
    (turn.previewLifecycle.finalFailed ||
      deliverySummary.skippedNonSilent > 0 ||
      deliverySummary.failedNonSilent > 0);
  const retryableDispatchFailure =
    turn.dispatchError ??
    (deliveryFailureWithoutFinalResponse
      ? new Error(
          `Telegram reply delivery failed without a final response (failed=${deliverySummary.failedNonSilent}, skipped=${deliverySummary.skippedNonSilent})`,
        )
      : null);

  if (statusReactionController && !hasVisibleResponse && !intentionalNoResponse) {
    finalizeStatusInBackground(
      turn.deferredToActiveRun ? "cancelled" : "error",
      turn.deferredToActiveRun ? "deferred finalize" : "error finalize",
    );
  }
  const shouldReturnRetryableDispatchFailure =
    retryDispatchErrors &&
    !turn.finalDispatchClaimed &&
    ((turn.dispatchError != null && !hasFinalResponse) ||
      (turn.dispatchError == null && deliveryFailureWithoutFinalResponse && !hasVisibleResponse));
  if (retryableDispatchFailure && shouldReturnRetryableDispatchFailure) {
    return { kind: "failed-retryable", error: retryableDispatchFailure };
  }
  if (!hasVisibleResponse && !intentionalNoResponse) {
    return { kind: "completed" };
  }

  const scheduleDmTopicLabel = () => {
    if (!autoTopicConfig || !topicSession) {
      return;
    }
    const { entry, initialTopic, topicNameScope, sessionKey, prepared } = topicSession;
    const storePath = context.turn.storePath;
    const { RawBody, BodyForAgent, Body, media } = dispatchContext.ctxPayload;
    const labelSource = RawBody?.trim() || BodyForAgent?.trim();
    const userMessage = truncateUtf16Safe(
      labelSource || formatMediaPlaceholderText(media ?? []) || Body || "",
      500,
    );
    if (!userMessage.trim()) {
      return;
    }
    const topicThreadId = dispatchContext.threadSpec.id!;
    const topicNameBeforeLabel =
      initialTopic?.name ?? dispatchContext.ctxPayload.ThreadLabel ?? entry?.topicName;
    const eligible =
      initialTopic?.nameIsImplicit ??
      (!topicNameBeforeLabel || topicNameBeforeLabel === "New Thread");
    const refine =
      !eligible && cfg.session?.refineTitles === true && initialTopic?.autoNamed === true;
    if ((!eligible && !refine) || entry?.label?.trim()) {
      return;
    }
    void runInDetachedAsyncContext(async () => {
      try {
        let labelInput = userMessage;
        if (refine) {
          const recent = await readRecentUserAssistantTextForSession({
            agentId: resolveAgentIdFromSessionKey(sessionKey),
            storePath,
            sessionKey,
            role: "user",
            limit: 20,
          });
          const messages = recent.filter(({ text }) => !text.startsWith("/"));
          if (messages.length <= TOPIC_LABEL_REFINE_AFTER) {
            return;
          }
          labelInput = [
            `Current topic name: ${topicNameBeforeLabel}`,
            ...messages.map(({ text }) => `User: ${truncateUtf16Safe(text, 300)}`),
          ].join("\n");
        }
        const label = await generateTopicLabel({
          userMessage: labelInput,
          prompt: refine
            ? `${autoTopicConfig.prompt} The input has the current topic name and the user's messages, oldest first. If the name still covers the subject, even broadly, return it unchanged.`
            : media?.length
              ? autoTopicConfig.prompt
              : `${autoTopicConfig.prompt} If the message is only a greeting or small talk with no topic or task, return exactly NO_TOPIC instead. A greeting with a task should be labeled by its task.`,
          maxLength: 128,
          cfg,
          agentId: dispatchContext.route.agentId,
          agentDir: resolveAgentDir(cfg, dispatchContext.route.agentId),
        });
        if (
          !label ||
          (!media?.length && /^(?:NO_TOPIC|(["'`]|\*\*?)NO_TOPIC\1)[.!?]?$/iu.test(label.trim()))
        ) {
          logVerbose("auto-topic-label: no topic to name");
          return;
        }
        logVerbose(`auto-topic-label: generated label (len=${label.length})`);
        const expectedOccurrence =
          prepared ??
          (entry && {
            sessionId: entry.sessionId,
            lifecycleRevision: entry.lifecycleRevision,
          });
        const isCurrentTopicSession = async () => {
          const current = await getSessionEntryAsync({
            storePath,
            sessionKey,
            readConsistency: "latest",
            expectedOccurrence,
          });
          if (Boolean(expectedOccurrence) !== Boolean(current) || current?.label?.trim()) {
            logVerbose("auto-topic-label: session changed, skipping rename");
            return false;
          }
          return true;
        };
        const isTopicUnchanged = async () => {
          const observed = await peekTopicName(
            dispatchContext.chatId,
            topicThreadId,
            topicNameScope,
          );
          if (
            observed &&
            (observed.name !== topicNameBeforeLabel ||
              (refine ? !observed.autoNamed : observed.nameIsImplicit === false))
          ) {
            logVerbose("auto-topic-label: topic name changed, skipping rename");
            return false;
          }
          return true;
        };
        const editKey = `${topicNameScope}:${dispatchContext.chatId}:${topicThreadId}`;
        await dmTopicEdits.enqueue(editKey, async () => {
          if (!(await isCurrentTopicSession()) || !(await isTopicUnchanged())) {
            return;
          }
          if (label !== topicNameBeforeLabel) {
            await bot.api.editForumTopic(dispatchContext.chatId, topicThreadId, { name: label });
            if (!(await isTopicUnchanged())) {
              return;
            }
          }
          await updateTopicName(
            dispatchContext.chatId,
            topicThreadId,
            { name: label, autoNamed: cfg.session?.refineTitles === true && !refine },
            topicNameScope,
          );
          if (
            !expectedOccurrence ||
            !(await isCurrentTopicSession()) ||
            (await peekTopicName(dispatchContext.chatId, topicThreadId, topicNameScope))?.name !==
              label
          ) {
            return;
          }
          await recordSessionMetaFromInbound({
            storePath,
            sessionKey,
            ctx: { ...dispatchContext.ctxPayload, ThreadLabel: label },
            createIfMissing: false,
            expectedOccurrence,
          });
          logVerbose(`auto-topic-label: renamed topic ${dispatchContext.chatId}/${topicThreadId}`);
        });
      } catch (err) {
        logVerbose(`auto-topic-label: failed: ${String(err)}`);
      }
    });
  };
  scheduleDmTopicLabel();
  if (statusReactionController) {
    finalizeStatusInBackground(
      turn.agentRunFailed ||
        turn.dispatchError != null ||
        turn.previewLifecycle.finalFailed ||
        (turn.previewLifecycle.finalDelivered && !turn.previewLifecycle.finalSucceeded) ||
        sentFallback
        ? "error"
        : "done",
      "finalize",
    );
  }
  return { kind: "completed" };
};
