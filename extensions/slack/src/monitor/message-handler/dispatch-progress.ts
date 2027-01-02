import type { AgentRunTerminalOutcome } from "openclaw/plugin-sdk/channel-inbound";
import {
  type AgentPlanStep,
  buildChannelProgressDraftLineForEntry,
  createChannelProgressDraftCompositor,
  createChannelProgressWorkCounter,
  createDraftStreamLoop,
  createLivePreviewLifecycle,
  resolveChannelProgressDraftMaxLineChars,
  resolveChannelStreamingPreviewToolProgress,
  type ChannelProgressDraftCompositorSnapshot,
  type ChannelProgressDraftLine,
  type LivePreviewDeliveryResult,
} from "openclaw/plugin-sdk/channel-outbound";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import type {
  GetReplyOptions,
  ReplyDispatchKind,
  ReplyDispatchRuntimeInfo,
  ReplyPayload,
} from "openclaw/plugin-sdk/reply-runtime";
import { danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  sanitizeAssistantVisibleText,
  stripInlineDirectiveTagsForDelivery,
} from "openclaw/plugin-sdk/text-chunking";
import { createSlackDraftStream } from "../../draft-stream.js";
import { formatSlackError } from "../../errors.js";
import { SLACK_TEXT_LIMIT } from "../../limits.js";
import { buildSlackProgressTextBlocks } from "../../progress-blocks.js";
import { applyAppendOnlyStreamUpdate } from "../../stream-mode.js";
import { appendSlackStream } from "../../streaming.js";
import { resolveExplicitSlackProgressTitle } from "./dispatch-helpers.js";
import {
  createSlackDraftProgressCardRuntime,
  formatSlackProgressDraftLine,
} from "./dispatch-progress-card.js";
import { createSlackNativeProgressTransport } from "./dispatch-progress-native.js";
import {
  createSlackReasoningCardsRuntime,
  pushSlackReasoningPreview,
} from "./dispatch-progress-reasoning.js";
import {
  combineProgressHeadlineAndExplanation,
  isSlackProgressTitleText,
  resolveNativeProgressNarration,
} from "./dispatch-progress-render.js";
import { createSlackRetainedProgress } from "./dispatch-progress-retained.js";
import { createSlackNativeStreamOrder } from "./dispatch-progress-stream-order.js";
import { createSlackNativeProgressStream } from "./dispatch-progress-stream.js";
import type { SlackDispatchSetup } from "./dispatch-setup.js";
import type { SlackStreamingDeliveryRuntime } from "./dispatch-streaming.js";

type SlackItemEvent = Parameters<NonNullable<GetReplyOptions["onItemEvent"]>>[0];

const SLACK_NATIVE_PROGRESS_TICK_MS = 15_000;

export function createSlackProgressRuntime(runtimeParams: {
  setup: SlackDispatchSetup;
  delivery: SlackStreamingDeliveryRuntime;
}) {
  const { setup, delivery } = runtimeParams;
  const {
    cfg,
    hasSlackCustomIdentity,
    prepared,
    replyPlan,
    runtime,
    slackIdentity,
    slackStreaming,
    slackProgressStyle,
    quietProgress,
    shouldUseDraftStream,
    useStreaming,
  } = setup;
  const { account, ctx, message, slackMessageMetadata } = prepared;
  const isProgressMode = slackStreaming.mode === "progress";
  const useNativeProgressStreaming = useStreaming && isProgressMode;
  const progressDraftActive = shouldUseDraftStream || useNativeProgressStreaming;
  const draftStream = progressDraftActive
    ? createSlackDraftStream({
        target: prepared.replyTarget,
        cfg,
        token: ctx.botToken,
        accountId: account.accountId,
        eventScope: prepared.eventScope,
        replyRootSessionKey:
          isProgressMode &&
          prepared.isRoomish &&
          prepared.replyToMode === "off" &&
          !setup.streamThreadHint
            ? prepared.ctxPayload.SessionKey
            : undefined,
        ...(!hasSlackCustomIdentity && slackIdentity ? { identity: slackIdentity } : {}),
        ...(slackMessageMetadata ? { metadata: slackMessageMetadata } : {}),
        maxChars: Math.min(ctx.textLimit, SLACK_TEXT_LIMIT),
        resolveThreadTs: () => {
          const ts = replyPlan.peekThreadTs();
          if (ts) {
            delivery.usedReplyThreadTs ??= ts;
          }
          return ts;
        },
        warn: logVerbose,
      })
    : undefined;
  const previewToolProgressEnabled =
    progressDraftActive &&
    resolveChannelStreamingPreviewToolProgress(
      account.config,
      !isProgressMode,
      slackStreaming.mode,
    );
  let appendState = { rendered: "", source: "" };
  let cardPostRequested = false;
  let nativeProgressTerminalStatus: "complete" | "error" | "waiting" | "silent" = "silent";
  const nativeStreamOrder = createSlackNativeStreamOrder();
  const withNativeStreamOrder = nativeStreamOrder.run;
  const progressWorkCounter = createChannelProgressWorkCounter();
  const runningTools = new Map<string, { line: ChannelProgressDraftLine; startedAt: number }>();
  let thinkingSince = Date.now();
  let commentaryNotes: { id: string; text: string; afterLineId?: string }[] = [];
  const noteCommentary = (payload: SlackItemEvent) => {
    if (payload.phase === "start" || payload.phase === "update") {
      return;
    }
    const text = stripInlineDirectiveTagsForDelivery(payload.progressText ?? "")
      .text.replace(/\s+/gu, " ")
      .trim();
    const id = payload.itemId ?? text;
    const existing = commentaryNotes.find((note) => note.id === id);
    if (!text) {
      commentaryNotes = commentaryNotes.filter((note) => note !== existing);
    } else if (existing) {
      existing.text = text;
    } else {
      const newest = progressDraft.getSnapshot().lines.at(-1);
      commentaryNotes.push({
        id,
        text,
        ...(typeof newest === "object" && newest.id ? { afterLineId: newest.id } : {}),
      });
    }
  };
  const withCommentaryNotes = (
    snapshot: ChannelProgressDraftCompositorSnapshot,
  ): ChannelProgressDraftCompositorSnapshot => {
    if (commentaryNotes.length === 0) {
      return snapshot;
    }
    const lines = [...snapshot.lines];
    const isCommentary = (line: (typeof lines)[number] | undefined) =>
      typeof line === "object" && line.id?.startsWith("commentary:") === true;
    for (const note of commentaryNotes) {
      let index = note.afterLineId
        ? lines.findIndex((line) => typeof line === "object" && line.id === note.afterLineId) + 1
        : 0;
      if (note.afterLineId && index === 0) {
        index = lines.length;
      }
      while (index < lines.length && isCommentary(lines[index])) {
        index += 1;
      }
      lines.splice(index, 0, {
        id: `commentary:${note.id}`,
        kind: "item",
        label: "Commentary",
        text: note.text,
        prefix: false,
      });
    }
    return { ...snapshot, lines };
  };
  const noteItemActivity = (payload: SlackItemEvent) => {
    if (payload.kind === "preamble") {
      if (commentaryNotesEnabled) {
        noteCommentary(payload);
      }
      return;
    }
    const id = payload.itemId ?? payload.toolCallId;
    if (!id) {
      return;
    }
    if (payload.phase === "end" || (payload.status && payload.status !== "running")) {
      if (runningTools.delete(id) && runningTools.size === 0) {
        thinkingSince = Date.now();
      }
      return;
    }
    const { kind: itemKind, ...input } = payload;
    const line = buildChannelProgressDraftLineForEntry(account.config, {
      event: "item",
      ...input,
      itemKind,
    });
    if (line?.toolName) {
      runningTools.set(id, { line, startedAt: runningTools.get(id)?.startedAt ?? Date.now() });
    }
  };
  const resolveSummaryActivity = () => {
    const running = [...runningTools.values()].at(-1);
    return running
      ? { line: running.line, elapsedMs: Date.now() - running.startedAt }
      : { elapsedMs: Date.now() - thinkingSince };
  };
  const progressSeed = `${account.accountId}:${message.channel}`;
  const compactProgress = isProgressMode && slackProgressStyle === "compact";
  const preambleOnlyProgress = compactProgress && !previewToolProgressEnabled;
  const useDraftProgressCard =
    shouldUseDraftStream && isProgressMode && slackProgressStyle === "card";
  const useProgressCard = useDraftProgressCard || useNativeProgressStreaming;
  const explicitProgressTitle = resolveExplicitSlackProgressTitle(account.config);
  const commentaryRows = useNativeProgressStreaming && !previewToolProgressEnabled;
  const reasoningCards = createSlackReasoningCardsRuntime({
    entry: account.config,
    nativeCard: useNativeProgressStreaming,
    toolRows: previewToolProgressEnabled,
    commentaryRows,
    compositor: () => progressDraft,
    admits: (line) => nativeStream.admitsRow(line),
    flushQueued: () => withNativeStreamOrder(() => nativeStream.drainBeforeClose()),
    noteQueued: () => nativeUpdates.update(true),
  });
  const useStreamRollover = useNativeProgressStreaming;
  const progressDraftMaxLineChars = resolveChannelProgressDraftMaxLineChars(account.config);
  const progressCard = createSlackDraftProgressCardRuntime({
    setup,
    draftStream,
    enabled: useDraftProgressCard,
    detailed: previewToolProgressEnabled,
    progressWorkCounter: previewToolProgressEnabled ? progressWorkCounter : undefined,
    explicitTitle: explicitProgressTitle,
    maxLineChars: progressDraftMaxLineChars,
    getSnapshot: () => progressDraft.getSnapshot(),
    getThreadTs: () => delivery.usedReplyThreadTs,
  });
  const nativeTransport = createSlackNativeProgressTransport({ setup, delivery });
  const dropDetachedProgressCards = async () => {
    if (!useDraftProgressCard) {
      return;
    }
    await draftStream?.dropDetachedMessages();
  };

  const appendNativeProgressCompletion = async () => {
    const session = delivery.streamSession;
    if (!session || delivery.streamFailed || nativeStream.completionSent) {
      return;
    }
    const chunks = buildNativeProgressCompletionChunks(nativeProgressTerminalStatus);
    if (!chunks?.length) {
      return;
    }
    const narrationUpdate = nativeStream.resolveNarrationUpdate(
      resolveNativeProgressNarration(progressDraft.getSnapshot(), {
        commentaryRows: !previewToolProgressEnabled,
      }),
    );
    try {
      delivery.streamLedger.record({ chunks });
      await appendSlackStream({ session, chunks });
      nativeStream.commitNarration(narrationUpdate.next);
      nativeStream.completionSent = true;
      delivery.observedReplyDelivery ||= session.delivered;
    } catch (err) {
      delivery.streamFailed = true;
      if (session.stopped) {
        await delivery.recoverRejectedCompletion(session, chunks, err);
      }
      runtime.error?.(
        danger(`slack-stream: native progress completion failed: ${formatSlackError(err)}`),
      );
    }
  };

  const resolveNativeProgressTitle = (
    snapshot: ChannelProgressDraftCompositorSnapshot,
    completed = false,
  ) => {
    if (completed && !previewToolProgressEnabled) {
      return explicitProgressTitle;
    }
    const headline = snapshot.statusHeadline?.replace(/\s+/gu, " ").trim();
    const headlineIsNote =
      headline !== undefined &&
      commentaryNotes.some((note) => note.text.includes(headline) || headline.includes(note.text));
    return combineProgressHeadlineAndExplanation(
      explicitProgressTitle ??
        (completed ? reasoningCards.summaryTitle() : undefined) ??
        (headlineIsNote ? undefined : snapshot.statusHeadline),
      snapshot.planExplanation,
    );
  };

  const nativeStream = createSlackNativeProgressStream({
    delivery,
    transport: nativeTransport,
    replyPlan,
    runtime,
    rollover: useStreamRollover,
    explicitTitle: explicitProgressTitle,
    maxLineChars: progressDraftMaxLineChars,
    summaryRow: !previewToolProgressEnabled,
    resolveSummaryActivity,
    getSnapshot: () => withCommentaryNotes(progressDraft.getSnapshot()),
    resolveTitle: resolveNativeProgressTitle,
    answerStatus: () => nativeProgressTerminalStatus,
    resolveSessionLinks: () => progressCard.resolveSessionLinks(),
    onRolled: (throughCard) => reasoningCards.rollover(throughCard),
    pendingRows: () => reasoningCards.pendingRows(),
    releasePending: async () =>
      (await nativeStreamOrder.waitForFlushes()) ? await reasoningCards.release() : undefined,
    peekPendingLines: () => reasoningCards.peekPendingLines(),
    markPendingPlaced: (lineIds) => reasoningCards.markPlaced(lineIds),
  });
  const buildNativeProgressCompletionChunks = nativeStream.buildCompletionChunks;
  const terminalChunks = (outcome?: AgentRunTerminalOutcome, delivered = false) => {
    if (nativeStream.completionSent) {
      return undefined;
    }
    if (outcome === "failed" || nativeProgressTerminalStatus === "error") {
      return buildNativeProgressCompletionChunks("error");
    }
    if (outcome === "aborted") {
      return buildNativeProgressCompletionChunks("stopped");
    }
    return buildNativeProgressCompletionChunks(
      delivered && nativeProgressTerminalStatus === "silent"
        ? "complete"
        : nativeProgressTerminalStatus,
    );
  };

  const drainNativeProgressBeforeClose = async () => {
    if (useNativeProgressStreaming && !nativeStream.completionSent) {
      await withNativeStreamOrder(() => nativeStream.drainBeforeClose());
    }
  };

  const updateNativeProgressStreamNow = async (): Promise<boolean> => {
    if (!useNativeProgressStreaming || delivery.streamFailed || nativeUpdatesStopped) {
      return false;
    }
    const canContinue = await nativeTransport.waitForStart();
    if (!canContinue) {
      return false;
    }
    const { sent } = await nativeStream.send();
    if (delivery.streamSession && !nativeUpdatesStopped && !livenessTick) {
      livenessTick = setInterval(() => {
        const session = delivery.streamSession;
        if (session && !session.stopped && !nativeStreamOrder.inTask) {
          nativeUpdates.update(true);
        }
      }, SLACK_NATIVE_PROGRESS_TICK_MS);
      livenessTick.unref?.();
    }
    return sent;
  };

  let nativeUpdatesStopped = false;
  let livenessTick: ReturnType<typeof setInterval> | undefined;
  const nativeUpdates = createDraftStreamLoop<boolean>({
    throttleMs: 1_000,
    coalesceInFlight: true,
    emptyValue: false,
    isEmpty: (pending) => !pending,
    isStopped: () => nativeUpdatesStopped,
    sendOrEditStreamMessage: () => nativeStreamOrder.runLoopSend(updateNativeProgressStreamNow),
    onBackgroundFlushError: (err) =>
      runtime.error?.(danger(`slack-stream: progress update failed: ${formatSlackError(err)}`)),
  });
  const cancelNativeUpdates = async () => {
    nativeUpdatesStopped = true;
    clearInterval(livenessTick);
    livenessTick = undefined;
    nativeUpdates.stop();
    await nativeUpdates.waitForInFlight();
  };
  const appendNativeNarration = (
    payload: ReplyPayload,
    kind: ReplyDispatchKind,
  ): Promise<LivePreviewDeliveryResult> =>
    withNativeStreamOrder(async () => {
      if (
        isSlackProgressTitleText(payload.text, progressDraft.getSnapshot(), explicitProgressTitle)
      ) {
        return { visibleReplySent: false };
      }
      const narrationUpdate = nativeStream.resolveNarrationUpdate(payload.text?.trimEnd());
      if (
        !narrationUpdate.delta ||
        !(await nativeStream.ensureRoomForNarration(narrationUpdate.delta))
      ) {
        return { visibleReplySent: false };
      }
      const result = await delivery.deliverWithStreaming({
        payload,
        kind,
        streamText: narrationUpdate.delta,
        appendSeparator: false,
        taskDisplayMode: "plan",
        onMessageTooLong: nativeStream.retryNarrationOnNewMessage,
      });
      if (result.visibleReplySent && !delivery.streamFailed) {
        nativeStream.commitNarration(narrationUpdate.next);
      }
      return result;
    });

  const resetProgressTurnState = () => {
    progressWorkCounter.reset();
    cardPostRequested = false;
    reasoningCards.reset();
    nativeStream.reset();
    runningTools.clear();
    thinkingSince = Date.now();
    commentaryNotes = [];
  };

  const clearDraft = async () => {
    cardPostRequested = false;
    await draftStream?.clear();
    draftStream?.forceNewMessage();
  };

  const progressDraft = createChannelProgressDraftCompositor({
    preparedItems: true,
    entry: reasoningCards.compositorEntry,
    mode: slackStreaming.mode,
    active: progressDraftActive,
    seed: progressSeed,
    formatLine: formatSlackProgressDraftLine,
    reasoningLinePrefix: "🧠 ",
    reasoningGate: !preambleOnlyProgress,
    updateOnLineChange: useProgressCard || preambleOnlyProgress,
    update: async (previewText, { snapshot, flush }) => {
      if (useNativeProgressStreaming && !delivery.streamFailed) {
        const priorSnapshot = nativeStream.snapshot;
        const priorNarration = nativeStream.narrationRenderedText;
        nativeUpdates.update(true);
        if (nativeStreamOrder.inTask) {
          return false;
        }
        if (flush) {
          await nativeStreamOrder.trackFlush(() => nativeUpdates.flush());
        } else {
          await nativeUpdates.waitForInFlight();
        }
        if (!delivery.streamFailed) {
          return (
            priorSnapshot !== nativeStream.snapshot ||
            priorNarration !== nativeStream.narrationRenderedText
          );
        }
      }
      if (!draftStream || delivery.streamSession?.stoppedBySlack) {
        return false;
      }
      const latestLine = snapshot.lines.at(-1);
      if (preambleOnlyProgress && typeof latestLine === "object" && latestLine.complete === false) {
        return false;
      }
      const cardBlocks = useProgressCard
        ? progressCard.resolvePresentation(snapshot, "working")
        : undefined;
      if (cardBlocks?.length === 0) {
        if (cardPostRequested || draftStream.messageId()) {
          await clearDraft();
        }
        return false;
      }
      if (cardBlocks) {
        draftStream.update({ text: progressCard.resolveCardText(cardBlocks), blocks: cardBlocks });
        cardPostRequested = true;
      } else if (compactProgress || snapshot.preparedBlocks) {
        draftStream.update({
          text: previewText,
          ...(compactProgress ? { escapeMentions: true as const } : {}),
          ...(preambleOnlyProgress ? { allowNewMessage: true } : {}),
          ...(snapshot.preparedBlocks
            ? { blocks: buildSlackProgressTextBlocks(snapshot.preparedBlocks) }
            : {}),
        });
      } else {
        draftStream.update(previewText);
      }
      if (flush) {
        await draftStream.flush();
      }
      return Boolean(draftStream.messageId() && draftStream.channelId());
    },
    deleteCurrent: async () => {
      if (useNativeProgressStreaming && !delivery.streamFailed) {
        nativeUpdates.update(true);
        await nativeUpdates.flush();
      } else {
        await clearDraft();
      }
    },
  });
  const previewLifecycle = createLivePreviewLifecycle<
    ReplyPayload,
    { channelId: string; messageId: string }
  >({
    draft:
      draftStream && !useDraftProgressCard
        ? {
            flush: draftStream.flush,
            discardPending: draftStream.discardPending,
            seal: draftStream.seal,
            id: () => {
              const channelId = draftStream.channelId();
              const messageId = draftStream.messageId();
              return channelId && messageId ? { channelId, messageId } : undefined;
            },
            clear: async (): Promise<void> => {
              await draftStream.clear({
                preserveHumanReplies: !isProgressMode && previewLifecycle.finalDelivered,
              });
            },
          }
        : undefined,
    cleanupUndelivered: true,
    onFinalStarted: () => {
      if (!useNativeProgressStreaming) {
        progressDraft.markFinalReplyStarted();
      }
    },
    onFinalDelivered: () => progressDraft.markFinalReplyDelivered(),
    onCleanupFailure: (error) =>
      logVerbose(`slack: progress preview cleanup failed (${formatSlackError(error)})`),
  });
  const commentaryProgressEnabled = !commentaryRows && progressDraft.commentaryProgressEnabled;
  const commentaryNotesEnabled =
    commentaryRows && account.config.streaming?.progress?.commentary === undefined;

  let nativeFinalDelivery: Promise<unknown> | undefined;
  const deliverNativeFinal = async (
    payload: ReplyPayload,
    kind: ReplyDispatchKind,
  ): Promise<LivePreviewDeliveryResult> => {
    const run = cancelNativeUpdates().then(() =>
      withNativeStreamOrder(() => deliverNativeFinalNow(payload, kind)),
    );
    nativeFinalDelivery = run.catch(() => undefined);
    return await run;
  };

  const deliverNativeFinalNow = async (payload: ReplyPayload, kind: ReplyDispatchKind) => {
    const streamReady = await nativeTransport.waitForStart();
    await delivery.rotateInterruptedStream();
    const finalThreadTs = delivery.nativeFinalThreadTs();
    const canFinishInStream = delivery.canFinishNativeFinal(payload, streamReady);
    if (payload.isError) {
      nativeProgressTerminalStatus = "error";
    } else if (nativeProgressTerminalStatus === "silent") {
      nativeProgressTerminalStatus = "complete";
    }
    if (canFinishInStream) {
      await nativeStream.prepareForAnswer(payload);
    } else {
      await nativeStream.drainBeforeClose();
    }
    progressDraft.markFinalReplyStarted();
    if (canFinishInStream) {
      await appendNativeProgressCompletion();
      return await delivery.deliverWithStreaming({
        payload,
        kind,
        onMessageTooLong: nativeStream.retryAnswerOnNewMessage,
      });
    }
    const result = await delivery.deliverNormally({
      payload,
      kind,
      forcedThreadTs: finalThreadTs,
      supersedesProgress: true,
    });
    await appendNativeProgressCompletion();
    return result;
  };

  const finishNativeProgressTurn = async (
    completionChunks: ReturnType<typeof buildNativeProgressCompletionChunks>,
  ) => {
    if (delivery.nativeProgressStreamStartPromise) {
      await delivery.nativeProgressStreamStartPromise.catch(() => null);
    }
    const closeout = await delivery.finishStream(completionChunks);
    if (completionChunks?.length && closeout.landed) {
      nativeStream.completionSent = true;
    }
    await previewLifecycle.cleanup();
    draftStream?.forceNewMessage();
    delivery.streamSession = null;
    delivery.nativeProgressStreamStartPromise = null;
    delivery.nativeProgressStreamThreadTs = undefined;
    delivery.streamFailed = false;
  };

  const adoptProgressDraft = async (
    payload: ReplyPayload,
    info: Pick<
      ReplyDispatchRuntimeInfo,
      "kind" | "adoptProgressDraft" | "onPlatformSendDispatch" | "assertPlatformSendAuthorized"
    >,
  ): Promise<boolean> => {
    const adopt = info.adoptProgressDraft;
    if (
      !adopt ||
      !draftStream ||
      !isProgressMode ||
      info.kind !== "final" ||
      payload.isError ||
      payload.interactive !== undefined ||
      payload.presentation !== undefined ||
      payload.channelData !== undefined ||
      resolveSendableOutboundReplyParts(payload).hasMedia
    ) {
      return false;
    }
    await info.onPlatformSendDispatch?.();
    info.assertPlatformSendAuthorized?.();
    await progressDraft.start();
    const native = useNativeProgressStreaming && !delivery.streamFailed;
    if (native) {
      await nativeUpdates.flush();
      await cancelNativeUpdates();
      await drainNativeProgressBeforeClose();
    } else {
      await draftStream.flush();
    }
    const session = native ? delivery.streamSession : null;
    const nativeMessageId = session?.streamer.ts;
    if (native && (!session?.delivered || !nativeMessageId || session.stoppedBySlack)) {
      return false;
    }
    info.assertPlatformSendAuthorized?.();
    const retained = draftStream.retainMessage(
      nativeMessageId ? { channelId: message.channel, messageId: nativeMessageId } : undefined,
    );
    if (!retained) {
      return false;
    }
    if (session) {
      const { landed } = await delivery.finishStream(
        buildNativeProgressCompletionChunks("waiting"),
        true,
      );
      if (!session.stoppedBySlack) {
        progressDraft.cancel();
        nativeStream.completionSent = true;
        delivery.usedReplyThreadTs ??= session.threadTs;
        delivery.streamSession = null;
        delivery.nativeProgressStreamStartPromise = null;
      }
      if (!landed) {
        retained.release();
        return false;
      }
    }
    const retainedDraft = createSlackRetainedProgress({
      entry: account.config,
      seed: progressSeed,
      compact: compactProgress && !native,
      card: progressCard,
      message: retained,
      initialSnapshot: withCommentaryNotes(progressDraft.getSnapshot()),
    });
    if (!adopt(retainedDraft)) {
      try {
        await retained.remove();
      } catch (error) {
        logVerbose(`slack: declined progress cleanup failed (${formatSlackError(error)})`);
      } finally {
        retained.release();
      }
      return false;
    }
    progressDraft.cancel();
    delivery.observedReplyDelivery = true;
    return true;
  };

  const pushPlanProgress = async (
    steps?: AgentPlanStep[],
    explanation?: string,
    explanationFormat?: "plain",
  ) => {
    if (compactProgress) {
      return false;
    }
    return await progressDraft.pushPlanProgress(steps, { explanation, explanationFormat });
  };

  const updateDraftFromPartial = async (update: { text?: string; replace?: true }) => {
    if (isProgressMode) {
      return false;
    }
    const { text } = update;
    if (slackStreaming.mode === "partial" && update.replace && text === "") {
      await draftStream?.clear({ preserveHumanReplies: true });
      draftStream?.forceNewMessage();
      return false;
    }
    const trimmed = text && sanitizeAssistantVisibleText(text).trimEnd();
    if (!trimmed) {
      return false;
    }
    progressDraft.resetActivity({ suppressed: true });
    if (slackStreaming.mode === "block") {
      const next = applyAppendOnlyStreamUpdate({ incoming: trimmed, ...appendState });
      appendState = next;
      if (next.changed) {
        draftStream?.update(next.rendered);
      }
    } else {
      draftStream?.update(trimmed);
    }
    return false;
  };
  const pushReasoningProgress = async (payload?: {
    text?: string;
    isReasoningSnapshot?: boolean;
  }) => {
    if (!payload?.text) {
      return false;
    }
    if (!isProgressMode) {
      return await pushSlackReasoningPreview(progressDraft, payload, previewToolProgressEnabled);
    }
    if (reasoningCards.enabled) {
      return await reasoningCards.push(payload);
    }
    return await progressDraft.pushReasoningProgress(payload.text, {
      snapshot: payload.isReasoningSnapshot === true,
    });
  };
  const resetDraftDeliveryState = () => {
    appendState = { rendered: "", source: "" };
  };
  const beginNewProgressTurn = async (options?: { force?: boolean }) => {
    if (useNativeProgressStreaming) {
      if (options?.force !== true) {
        if (!nativeUpdatesStopped) {
          return false;
        }
        await nativeFinalDelivery;
      }
      await cancelNativeUpdates();
      await drainNativeProgressBeforeClose();
    }
    const priorSnapshot = progressDraft.getSnapshot();
    const completionChunks = useNativeProgressStreaming ? terminalChunks() : undefined;
    if (!progressDraft.beginNewTurn(options)) {
      return false;
    }
    if (useNativeProgressStreaming) {
      await finishNativeProgressTurn(completionChunks);
    } else {
      await progressCard.finalize("success", { snapshot: priorSnapshot });
      await previewLifecycle.cleanup();
      draftStream?.forceNewMessage();
      await dropDetachedProgressCards();
    }
    resetProgressTurnState();
    nativeProgressTerminalStatus = "silent";
    nativeUpdatesStopped = false;
    nativeUpdates.resetThrottleWindow();
    progressCard.reset();
    previewLifecycle.reset();
    delivery.resetDeliveryTracker();
    return true;
  };
  const onDraftBoundary = draftStream
    ? async () => {
        if (isProgressMode) {
          await beginNewProgressTurn();
        } else {
          resetDraftDeliveryState();
        }
        progressDraft.beginAssistantMessage();
      }
    : undefined;

  const onQueuedFollowupAdmitted = draftStream
    ? async () => {
        await draftStream.flush();
        if (isProgressMode) {
          await beginNewProgressTurn({ force: true });
          return;
        }
        await previewLifecycle.cleanup();
        previewLifecycle.reset();
        draftStream.forceNewMessage();
        delivery.resetDeliveryTracker();
        resetDraftDeliveryState();
        progressDraft.reset();
      }
    : undefined;
  const onQueuedFollowupSettled: GetReplyOptions["onQueuedFollowupSettled"] = draftStream
    ? async (outcome, delivered) => {
        if (useDraftProgressCard) {
          if (!progressCard.hasTerminalized) {
            await draftStream.clear();
          }
          await dropDetachedProgressCards();
          return;
        }
        progressDraft.markFinalReplyStarted();
        if (useNativeProgressStreaming) {
          await cancelNativeUpdates();
          await drainNativeProgressBeforeClose();
          await finishNativeProgressTurn(terminalChunks(outcome, delivered));
        } else {
          await draftStream.stop();
          await previewLifecycle.cleanup();
        }
      }
    : undefined;

  return {
    adoptProgressDraft,
    draftStream,
    previewLifecycle,
    useDraftProgressCard,
    useNativeProgressStreaming,
    progressDraftActive,
    canRenderPlanProgress: progressDraftActive && !compactProgress,
    preambleOnlyProgress,
    suppressDefaultToolProgressMessages:
      quietProgress || progressDraft.suppressDefaultToolProgressMessages,
    progressDraft,
    progressWorkCounter,
    commentaryProgressEnabled,
    async cancel() {
      progressDraft.cancel();
      await cancelNativeUpdates();
    },
    markNativeProgressCompletionSent() {
      nativeStream.completionSent = true;
    },
    onReplyPending: () => {
      if (nativeProgressTerminalStatus === "silent") {
        nativeProgressTerminalStatus = "waiting";
      }
    },
    get nativeProgressTerminalStatus() {
      return nativeProgressTerminalStatus;
    },
    appendNativeNarration,
    noteItemActivity,
    terminalChunks,
    deliverNativeFinal,
    drainNativeProgressBeforeClose,
    dropDetachedProgressCards,
    finalizeDraftProgressCard: progressCard.finalize,
    onVisibleWorkSessions: progressCard.onVisibleWorkSessions,
    onDraftBoundary,
    onQueuedFollowupAdmitted,
    onQueuedFollowupSettled,
    pushPlanProgress,
    pushReasoningProgress,
    reasoningCards,
    updateDraftFromPartial,
  };
}
