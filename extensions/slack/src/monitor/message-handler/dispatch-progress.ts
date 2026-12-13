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
  resolveChannelStreamingSuppressDefaultToolProgressMessages,
  type ChannelProgressDraftCompositorSnapshot,
  type ChannelProgressDraftLine,
  type LivePreviewDeliveryResult,
} from "openclaw/plugin-sdk/channel-outbound";
import type {
  GetReplyOptions,
  ReplyDispatchKind,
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
import { createSlackNativeStreamOrder } from "./dispatch-progress-stream-order.js";
import { createSlackNativeProgressStream } from "./dispatch-progress-stream.js";
import type { SlackDispatchSetup } from "./dispatch-setup.js";
import type { SlackStreamingDeliveryRuntime } from "./dispatch-streaming.js";

type SlackItemEvent = Parameters<NonNullable<GetReplyOptions["onItemEvent"]>>[0];

// Slack closes a native stream about ten minutes after it opened, and a quiet
// card has nothing to send while one tool runs. This tick moves the summary
// row's elapsed time and lets the age rollover run during silent work.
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
    previewStreamingEnabled,
  } = setup;
  const { account, ctx, message, slackMessageMetadata } = prepared;
  const isProgressMode = slackStreaming.mode === "progress";
  const useNativeProgressStreaming = useStreaming && isProgressMode;
  // Keep the existing temporary draft transport ready if native progress fails.
  const createDraft = shouldUseDraftStream || useNativeProgressStreaming;
  const draftStream = createDraft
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
        // Impersonated Slack messages cannot be deleted. Keep the temporary
        // preview app-authored and apply custom identity only to final delivery.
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
  const progressDraftActive = Boolean(draftStream);
  const previewToolProgressEnabled =
    progressDraftActive &&
    resolveChannelStreamingPreviewToolProgress(
      account.config,
      slackStreaming.mode !== "progress",
      slackStreaming.mode,
    );
  const suppressDefaultToolProgressMessages =
    quietProgress ||
    resolveChannelStreamingSuppressDefaultToolProgressMessages(account.config, {
      draftStreamActive: progressDraftActive,
      mode: slackStreaming.mode,
      previewToolProgressEnabled,
      previewStreamingEnabled,
    });
  let appendState = { rendered: "", source: "" };
  // A requested card post may still be queued or in flight without a message id.
  let cardPostRequested = false;
  // Terminal status of the turn's final payload; completion retries and
  // queued rotation must not repaint an errored turn as complete.
  let nativeProgressTerminalStatus: "complete" | "error" | "waiting" | "silent" = "silent";
  // Native streaming appends; overlapping updates would re-append identical
  // narration/chunks because delta state commits only after network success.
  const nativeStreamOrder = createSlackNativeStreamOrder();
  const withNativeStreamOrder = nativeStreamOrder.run;
  const progressWorkCounter = createChannelProgressWorkCounter();
  // The quiet card's summary row names what runs now and for how long: the
  // latest tool still running, else thinking since the last tool finished.
  const runningTools = new Map<string, { line: ChannelProgressDraftLine; startedAt: number }>();
  let thinkingSince = Date.now();
  // Commentary rows of the quiet native card: each complete model preamble,
  // anchored after the compositor line that was newest when it arrived so it
  // keeps its place among reasoning rows. The compositor keeps the preamble
  // as its headline, so a note alone does not start the card.
  let commentaryNotes: { id: string; text: string; afterLineId?: string }[] = [];
  const noteCommentary = (payload: SlackItemEvent) => {
    if (payload.phase === "start" || payload.phase === "update") {
      return;
    }
    // Same cleanup as the compositor's headline: delivery directives never show.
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
  // Compact quiet Slack is the latest model preamble, not the shared progress
  // card's summary. Keep reasoning and tool telemetry (including failures and
  // edit counters) out of this lane when refactoring channel presentation.
  const preambleOnlyProgress =
    isProgressMode && slackProgressStyle === "compact" && !previewToolProgressEnabled;
  // THIS BEHAVIOR IS INTENTIONAL AND MUST NOT BE CASUALLY ADJUSTED.
  // DO NOT CHANGE THIS WITHOUT APPROVAL FROM SJF OR PASHPASHPASH.
  const useDraftProgressCard =
    shouldUseDraftStream && isProgressMode && slackProgressStyle === "card";
  const explicitProgressTitle = resolveExplicitSlackProgressTitle(account.config);
  // The quiet native card shows the model's commentary as its rows instead
  // of tool rows, never also as reply text. `progress.commentary: false`
  // keeps the latest note as the card title.
  const commentaryRows = useNativeProgressStreaming && !previewToolProgressEnabled;
  const reasoningCards = createSlackReasoningCardsRuntime({
    entry: account.config,
    // Cards are task rows: they need a native card, detailed or quiet.
    nativeCard: useNativeProgressStreaming,
    toolRows: previewToolProgressEnabled,
    commentaryRows,
    compositor: () => progressDraft,
    admits: (line) => nativeStream.admitsRow(line),
    flushQueued: () => withNativeStreamOrder(() => nativeStream.drainBeforeClose()),
    noteQueued: () => nativeUpdates.update(true),
  });
  // A long turn fills a message past Slack's size or row cap, or outlives
  // the ~10 minute life of a native stream, so every native progress turn
  // rolls to continuation messages; a short turn stays on one message.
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
  // Card-only cleanup. Other draft modes abandon a preview holding streamed
  // assistant text the human already replied to; that message stays visible.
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
    const narrationUpdate = nativeStream.resolveNarrationUpdate(
      resolveNativeProgressNarration(progressDraft.getSnapshot(), {
        commentaryRows: !previewToolProgressEnabled,
      }),
    );
    if (!chunks?.length && !narrationUpdate.delta) {
      return;
    }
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

  // A running quiet card titles itself with its headline unless that is a
  // commentary note its rows already show; a finished quiet card says
  // Completed, Failed or Stopped. A finished detailed card summarizes the think.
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

  // Rows still queued when the turn ends go out through the chain, budgeted
  // and rolling as needed, before any closeout. `Now` runs inside the chain
  // before a final that does not stream; the other form joins it for the
  // silent closeout and turn rotation, where a streamed final drained already.
  const drainNativeProgressBeforeCloseNow = async () => {
    if (useStreamRollover) {
      await nativeStream.drainBeforeClose();
    }
  };
  const drainNativeProgressBeforeClose = async () => {
    if (useStreamRollover && !nativeStream.completionSent) {
      await withNativeStreamOrder(drainNativeProgressBeforeCloseNow);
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
        // Never opens a stream, and skipped while stream work is in flight (a
        // rate-limited Slack call waits there), so ticks never queue.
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
  // Read the latest compositor snapshot only when the batch sends. Terminal
  // delivery cancels pending batches before joining the same transport chain.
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
      // The same preamble reaches us as a reply payload and as the compositor
      // headline behind the card title. The card updates it in place, so
      // streaming it as text too would print the line twice.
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
        ...(useStreamRollover ? { onMessageTooLong: nativeStream.retryNarrationOnNewMessage } : {}),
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

  const progressDraft = createChannelProgressDraftCompositor({
    preparedItems: true,
    entry: reasoningCards.compositorEntry,
    mode: slackStreaming.mode,
    active: progressDraftActive,
    seed: progressSeed,
    formatLine: formatSlackProgressDraftLine,
    reasoningLinePrefix: "🧠 ",
    reasoningGate: !preambleOnlyProgress,
    // A completed preamble may have the same text as its final delta. Its
    // completion still has to reach the transport after a human boundary.
    updateOnLineChange: useNativeProgressStreaming || useDraftProgressCard || preambleOnlyProgress,
    update: async (previewText, options) => {
      if (useNativeProgressStreaming && !delivery.streamFailed) {
        const priorSnapshot = nativeStream.snapshot;
        const priorNarration = nativeStream.narrationRenderedText;
        nativeUpdates.update(true);
        if (useStreamRollover && nativeStreamOrder.inTask) {
          // Inside a chain task: the send in progress reads the lines itself
          // or the loop follows up; waiting here would wait on ourselves.
          return false;
        }
        if (options?.flush) {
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
      const snapshot = options.snapshot;
      const latestLine = snapshot.lines.at(-1);
      if (preambleOnlyProgress && typeof latestLine === "object" && latestLine.complete === false) {
        // Keep the last complete preamble visible. A human reply can rotate this
        // draft between deltas, leaving a word fragment visible until cleanup.
        return false;
      }
      const cardBlocks =
        useDraftProgressCard || useNativeProgressStreaming
          ? progressCard.resolvePresentation(snapshot, "working")
          : undefined;
      if (cardBlocks?.length === 0) {
        // Hidden state (e.g. a plan in the default card) can outlive the last visible
        // row; delete the card rather than leave a resolved approval on screen.
        if (cardPostRequested || draftStream.messageId()) {
          cardPostRequested = false;
          await draftStream.clear();
          draftStream.forceNewMessage();
        }
        return false;
      }
      draftStream.update(
        preambleOnlyProgress
          ? {
              text: previewText,
              escapeMentions: true,
              allowNewMessage: typeof latestLine !== "object" || latestLine.complete !== false,
              ...(snapshot.preparedBlocks
                ? { blocks: buildSlackProgressTextBlocks(snapshot.preparedBlocks) }
                : {}),
            }
          : cardBlocks
            ? {
                text: progressCard.resolveCardText(cardBlocks),
                blocks: cardBlocks,
              }
            : snapshot.preparedBlocks || (isProgressMode && slackProgressStyle === "compact")
              ? {
                  text: previewText,
                  ...(isProgressMode && slackProgressStyle === "compact"
                    ? { escapeMentions: true as const }
                    : {}),
                  ...(snapshot.preparedBlocks
                    ? { blocks: buildSlackProgressTextBlocks(snapshot.preparedBlocks) }
                    : {}),
                }
              : previewText,
      );
      if (cardBlocks) {
        cardPostRequested = true;
      }
      if (options?.flush) {
        await draftStream.flush();
      }
      return Boolean(draftStream.messageId() && draftStream.channelId());
    },
    deleteCurrent: async () => {
      if (useNativeProgressStreaming && !delivery.streamFailed) {
        // Native streams append task changes; clearing a plan retires its task rows.
        nativeUpdates.update(true);
        await nativeUpdates.flush();
      } else {
        cardPostRequested = false;
        await draftStream?.clear();
        draftStream?.forceNewMessage();
      }
    },
  });
  const previewLifecycle = createLivePreviewLifecycle<
    ReplyPayload,
    { channelId: string; messageId: string }
  >({
    // Native streams and persistent cards have their own terminal operations,
    // not temporary-preview deletion semantics.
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
    // The compositor takes no lines once the final started; with rollover the
    // native final marks it after the queued cards drained into it.
    onFinalStarted: () => {
      if (!useStreamRollover) {
        progressDraft.markFinalReplyStarted();
      }
    },
    onFinalDelivered: () => progressDraft.markFinalReplyDelivered(),
    onCleanupFailure: (error) =>
      logVerbose(`slack: progress preview cleanup failed (${formatSlackError(error)})`),
  });
  // Commentary on the quiet native card is its rows, never reply text too.
  const commentaryProgressEnabled = !commentaryRows && progressDraft.commentaryProgressEnabled;
  // Slack keeps the notes itself unless `progress.commentary` is set: false
  // keeps the headline, true already puts commentary lines on the card.
  const commentaryNotesEnabled =
    commentaryRows && account.config.streaming?.progress?.commentary === undefined;

  // Core fires onReasoningEnd and onAssistantMessageStart without awaiting
  // them, so a draft boundary can land while the final reply is delivered; it
  // waits for this, or it would stop the stream under the answer.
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
    // Optional progress may still be buffered locally. Join its stream so
    // final delivery cannot leave a second message to be flushed by stop.
    const canFinishInStream = delivery.canFinishNativeFinal(payload, streamReady);
    if (payload.isError) {
      nativeProgressTerminalStatus = "error";
    } else if (nativeProgressTerminalStatus === "silent") {
      nativeProgressTerminalStatus = "complete";
    }
    if (canFinishInStream) {
      await nativeStream.prepareForAnswer(payload);
      progressDraft.markFinalReplyStarted();
      // Flush the terminal task row before buffering the answer so Slack
      // preserves narration -> plan -> final answer ordering.
      await appendNativeProgressCompletion();
      return await delivery.deliverWithStreaming({
        payload,
        kind,
        ...(useStreamRollover ? { onMessageTooLong: nativeStream.retryAnswerOnNewMessage } : {}),
      });
    }
    await drainNativeProgressBeforeCloseNow();
    progressDraft.markFinalReplyStarted();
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

  const pushPlanProgress = async (
    steps?: AgentPlanStep[],
    explanation?: string,
    explanationFormat?: "plain",
  ) => {
    if (isProgressMode && slackProgressStyle === "compact") {
      return false;
    }
    return await progressDraft.pushPlanProgress(steps, { explanation, explanationFormat });
  };

  const updateDraftFromPartial = (text?: string) => {
    const trimmed = text && sanitizeAssistantVisibleText(text).trimEnd();
    if (!trimmed) {
      return false;
    }

    if (slackStreaming.mode === "block") {
      progressDraft.resetActivity({ suppressed: true });
      const next = applyAppendOnlyStreamUpdate({
        incoming: trimmed,
        ...appendState,
      });
      appendState = next;
      if (!next.changed) {
        return false;
      }
      draftStream?.update(next.rendered);
      return false;
    }

    if (isProgressMode) {
      return false;
    }

    progressDraft.resetActivity({ suppressed: true });
    draftStream?.update(trimmed);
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
      if (!nativeUpdatesStopped && options?.force !== true) {
        return false;
      }
      if (options?.force !== true) {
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
    // Native messages are one-shot streams. Stop the prior turn before the
    // reset compositor can publish the queued turn's first snapshot.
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
    // A re-armed turn is a new visible reply: it must not dedupe against or
    // inherit delivery state from the settled turn (mirrors queued admission).
    previewLifecycle.reset();
    delivery.resetDeliveryTracker();
    return true;
  };
  const onDraftBoundary =
    !shouldUseDraftStream && !useNativeProgressStreaming
      ? undefined
      : async () => {
          if (isProgressMode) {
            await beginNewProgressTurn();
            progressDraft.beginAssistantMessage();
            return;
          }
          // Model boundaries do not accept a provisional preview as a reply.
          // Keep editing it; the draft owner rotates separately when a human speaks.
          resetDraftDeliveryState();
          progressDraft.beginAssistantMessage();
        };

  const onQueuedFollowupAdmitted =
    !shouldUseDraftStream && !useNativeProgressStreaming
      ? undefined
      : async () => {
          // A queued input is a new visible reply even though it drains through
          // this turn's callbacks. Do not let it edit or dedupe against this run.
          await draftStream?.flush();
          if (isProgressMode) {
            await beginNewProgressTurn({ force: true });
          } else {
            await previewLifecycle.cleanup();
            previewLifecycle.reset();
            draftStream?.forceNewMessage();
          }
          delivery.resetDeliveryTracker();
          resetDraftDeliveryState();
          progressDraft.reset();
        };
  // A queued turn can drain after its dispatch returned, so dispatch closeout is
  // no longer available to settle its temporary presentation.
  const onQueuedFollowupSettled: GetReplyOptions["onQueuedFollowupSettled"] =
    !draftStream && !useNativeProgressStreaming
      ? undefined
      : async (outcome, delivered) => {
          if (useNativeProgressStreaming) {
            progressDraft.markFinalReplyStarted();
            await cancelNativeUpdates();
            await drainNativeProgressBeforeClose();
            await finishNativeProgressTurn(terminalChunks(outcome, delivered));
            return;
          }
          if (!useDraftProgressCard) {
            progressDraft.markFinalReplyStarted();
            await draftStream?.stop();
            await previewLifecycle.cleanup();
            return;
          }
          if (!progressCard.hasTerminalized) {
            await draftStream?.clear();
          }
          await dropDetachedProgressCards();
        };

  return {
    draftStream,
    previewLifecycle,
    useDraftProgressCard,
    useNativeProgressStreaming,
    progressDraftActive,
    preambleOnlyProgress,
    suppressDefaultToolProgressMessages,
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
