import {
  createChannelProgressDraftCompositor,
  createLivePreviewLifecycle,
  createPreviewMessageReceipt,
  isChannelProgressDraftWorkToolName,
  resolveChannelProgressDraftMaxLineChars,
  resolveChannelProgressDraftMaxLines,
  type ChannelProgressDraftLine,
} from "openclaw/plugin-sdk/channel-outbound";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { dispatchReplyWithBufferedBlockDispatcher } from "openclaw/plugin-sdk/reply-dispatch-runtime";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import type { ReplyDispatchRuntimeInfo } from "openclaw/plugin-sdk/reply-runtime";
import { deliverFallback } from "./bot-message-dispatch-delivery.js";
import {
  enqueueDraftEvent,
  prepareAnswerLaneForToolProgress,
  retireAnswerLane,
  rotateAnswerLaneForNewMessage,
} from "./bot-message-dispatch-draft.js";
import type {
  TelegramDispatchTurn as Turn,
  TelegramDispatchTurnConfig as TurnConfig,
  TelegramProgressStateSlice,
} from "./bot-message-dispatch.types.js";
import type { TelegramDraftPreview } from "./draft-stream-message.js";
import type { TelegramDraftStream } from "./draft-stream.js";
import type { DraftLaneState } from "./lane-delivery-text-deliverer.js";
import { hasTelegramNetworkErrorCode, TelegramRequestNotStartedError } from "./network-errors.js";
import { renderTelegramProgressDraftPreview } from "./progress-draft-preview.js";
import { deleteMessageTelegram, editMessageTelegram } from "./send.js";

type ProgressPlanDraft = Parameters<
  NonNullable<ReplyDispatchRuntimeInfo["keepProgressPlanDraft"]>
>[0];
type BufferedDispatchParams = Parameters<typeof dispatchReplyWithBufferedBlockDispatcher>[0];
type ReplyOptions = NonNullable<BufferedDispatchParams["replyOptions"]>;
type CallbackPayload<K extends keyof ReplyOptions> =
  NonNullable<ReplyOptions[K]> extends (...args: infer Args) => unknown ? Args[0] : never;

function buildTelegramProgressLine(
  id: string,
  icon: string,
  label: string,
): ChannelProgressDraftLine {
  return {
    id,
    kind: "item",
    icon,
    label,
    text: `${icon} ${label}`,
    prefix: false,
  };
}

function buildTelegramTextToolProgressLine(text: string, id?: string): ChannelProgressDraftLine {
  return {
    ...(id ? { id } : {}),
    kind: "item",
    label: "",
    text,
    prefix: false,
  };
}

type TelegramProgressDraftState = {
  answerLane: DraftLaneState;
  reasoningLane: DraftLaneState;
  streamReasoningInProgressDraft: boolean;
};

export function createProgressState(
  config: TurnConfig,
  draftState: TelegramProgressDraftState,
  getTurn: () => Turn,
): TelegramProgressStateSlice {
  const progressCompositor = createChannelProgressDraftCompositor({
    preparedItems: true,
    showWorkStatus: true,
    entry: config.telegramCfg,
    mode: config.streamMode,
    active: Boolean(draftState.answerLane.stream),
    seed: `${config.context.route.accountId}:${config.context.chatId}:${config.context.threadSpec.id ?? ""}`,
    reasoningGate: draftState.streamReasoningInProgressDraft,
    reasoningLinePrefix: "🧠 ",
    commentaryLinePrefix: "💬 ",
    toolIcons: true,
    compactToolRuns: true,
    commentaryItalics: false,
    updateOnLineChange: true,
    // Tool-log rows start the card; quiet work status keeps the startup delay.
    shouldStartNow: (line) =>
      typeof line === "object" && line.kind !== "operation-status" && Boolean(line.toolName),
    update: async (streamText, options) => {
      if (
        config.streamMode === "progress" &&
        !options.snapshot.statusHeadline &&
        options.snapshot.lines.length === 0 &&
        !options.snapshot.plan?.length &&
        (await getTurn().verboseProgressActive())
      ) {
        return false;
      }
      await prepareAnswerLaneForToolProgress(getTurn());
      draftState.answerLane.lastPartialText = streamText;
      draftState.answerLane.hasStreamedMessage = true;
      draftState.answerLane.finalized = false;
      draftState.answerLane.stream?.updatePreview(
        renderTelegramProgressDraftPreview(options.snapshot, {
          toolProgress: progressCompositor.previewToolProgressEnabled,
          richMessages: config.richMessages,
          maxLines: resolveChannelProgressDraftMaxLines(config.telegramCfg),
          maxLineChars: resolveChannelProgressDraftMaxLineChars(config.telegramCfg),
        }),
      );
      if (options.flush) {
        await draftState.answerLane.stream?.flush();
      }
      return undefined;
    },
    deleteCurrent: async () => await retireAnswerLane(getTurn(), "clear"),
  });
  const draftLanes = [draftState.answerLane, draftState.reasoningLane];
  const settleDraftLanes = async (method: "flush" | "discard" | "clear") => {
    for (const lane of draftLanes) {
      // Accepted blocks and pagination pages retain custody during cleanup.
      if (method !== "clear" || !lane.finalized) {
        await lane.stream?.[method]();
      }
    }
  };
  const previewLifecycle = createLivePreviewLifecycle<ReplyPayload, number>({
    draft: draftLanes.some((lane) => lane.stream)
      ? {
          flush: () => settleDraftLanes("flush"),
          id: () =>
            draftState.answerLane.stream?.messageId() ??
            draftState.reasoningLane.stream?.messageId(),
          discardPending: () => settleDraftLanes("discard"),
          clear: () => settleDraftLanes("clear"),
        }
      : undefined,
    cleanupUndelivered: true,
    onFinalStarted: () => progressCompositor.markFinalReplyStarted(),
    onFinalDelivered: () => progressCompositor.markFinalReplyDelivered(),
    onCleanupFailure: (error) =>
      config.runtime.error?.(`telegram preview cleanup failed: ${formatErrorMessage(error)}`),
  });
  return {
    verboseProgressActive: async () => false,
    progressCompositor,
    previewLifecycle,
    commentaryProgressEnabled: progressCompositor.commentaryProgressEnabled,
    progressPreambleEnabled:
      config.streamMode === "progress" && draftState.answerLane.stream ? true : undefined,
  };
}

export async function settleTelegramReplyNotice(
  turn: Turn,
  resumesAfterRestart: boolean,
): Promise<void> {
  if (
    turn.isSuperseded() ||
    turn.previewLifecycle.finalSucceeded ||
    turn.finalHandoff !== undefined ||
    turn.context.ctxPayload.InboundEventKind === "room_event" ||
    (!resumesAfterRestart && !turn.previewLifecycle.finalFailed)
  ) {
    return;
  }
  const text = resumesAfterRestart
    ? "Restarting. I'll finish this reply when I'm back."
    : hasTelegramNetworkErrorCode(turn.finalDeliveryError)
      ? "I couldn't deliver my reply because of a network problem. Please ask again."
      : "I couldn't deliver my reply. Please ask again.";
  const stream = turn.answerLane.stream;
  const messageId = stream?.messageId();
  if (
    turn.previewLifecycle.finalDelivered ||
    !stream ||
    typeof messageId !== "number" ||
    !Number.isFinite(messageId) ||
    turn.answerLane.finalized
  ) {
    await deliverFallback(
      turn,
      resumesAfterRestart ? { text, isStatusNotice: true } : { text, isError: true },
      turn.telegramCfg.silentErrorReplies === true,
    );
    return;
  }
  try {
    await stream.discard();
    if (turn.isSuperseded()) {
      return;
    }
    await editMessageTelegram(turn.context.chatId, messageId, text, {
      api: turn.bot.api,
      cfg: turn.cfg,
      accountId: turn.context.route.accountId,
      linkPreview: turn.telegramCfg.linkPreview,
    });
    turn.answerLane.finalized = true;
    turn.deliveryState.markDelivered();
    await turn.previewLifecycle.observeDelivery(
      {
        visibleReplySent: true,
        receipt: createPreviewMessageReceipt({ id: messageId }),
        content: text,
      },
      { isError: true },
    );
  } catch (error) {
    // An unavailable transport cannot terminalize the card. Keep its last visible
    // progress instead of replacing unknown final custody with a duplicate send.
    turn.runtime.error?.(`telegram failed preview settlement: ${formatErrorMessage(error)}`);
  }
}

type ProgressSnapshot = ReturnType<Turn["progressCompositor"]["getSnapshot"]>;

/** A compositor that renders a card outliving its turn with the turn's Telegram settings. */
function createRetainedProgressCompositor(
  turn: Turn,
  initialSnapshot: ProgressSnapshot,
  show: (preview: TelegramDraftPreview) => void | Promise<boolean>,
) {
  const compositor = createChannelProgressDraftCompositor({
    preparedItems: true,
    showWorkStatus: true,
    entry: turn.telegramCfg,
    mode: "progress",
    active: true,
    seed: `${turn.context.route.accountId}:${turn.context.chatId}:${turn.context.threadSpec.id ?? ""}`,
    reasoningGate: false,
    toolIcons: true,
    compactToolRuns: true,
    updateOnLineChange: true,
    initialSnapshot,
    update: (_text, options) =>
      show(
        renderTelegramProgressDraftPreview(options.snapshot, {
          toolProgress: compositor.previewToolProgressEnabled,
          richMessages: turn.richMessages,
          maxLines: resolveChannelProgressDraftMaxLines(turn.telegramCfg),
          maxLineChars: resolveChannelProgressDraftMaxLineChars(turn.telegramCfg),
        }),
      ),
  });
  return compositor;
}

/**
 * Keeps a confirmed progress card after its turn for the owner that adopted it.
 * The card keeps Telegram's rendering, throttling and deletion; only the
 * adopting owner's prepared items reach it.
 */
export function retainProgressDraft(turn: Turn, stream: TelegramDraftStream) {
  // Retirement revokes the card synchronously: renders still queued here and
  // edits still waiting for Telegram admission are rejected before network I/O.
  let retired = false;
  const assertNotRetired = () => {
    if (retired) {
      throw new TelegramRequestNotStartedError("Telegram retained progress retired");
    }
  };
  const compositor = createRetainedProgressCompositor(
    turn,
    turn.progressCompositor.getSnapshot(),
    (preview) => {
      if (!retired) {
        stream.updatePreview(preview, assertNotRetired);
      }
    },
  );
  // Nothing renders until adoption hands the card over and the owner pushes.
  let queue: Promise<unknown> | undefined;
  const enqueue = (work: () => Promise<unknown>) => {
    queue = (queue ?? compositor.start()).then(work).catch((error: unknown) => {
      turn.runtime.error?.(`telegram retained progress failed: ${formatErrorMessage(error)}`);
    });
  };
  return {
    push: (item: Parameters<Turn["progressCompositor"]["pushItemEvent"]>[0]) =>
      enqueue(() => compositor.pushItemEvent(item)),
    retire: () => {
      retired = true;
      enqueue(async () => {
        compositor.cancel();
        await stream.clear();
      });
    },
  };
}

/**
 * Keeps a step list's message after its turn for the session's plan keeper.
 * The message outlives the turn's Telegram client, which an account restart
 * (config reload, polling recovery) shuts down, so each edit and the final
 * delete resolve the account's current client.
 */
export function keepProgressPlanMessage(
  turn: Turn,
  messageId: number,
  initialSnapshot: ProgressSnapshot,
): ProgressPlanDraft {
  const target = { cfg: turn.cfg, accountId: turn.context.route.accountId };
  let retired = false;
  const compositor = createRetainedProgressCompositor(turn, initialSnapshot, async (preview) => {
    if (retired) {
      return false;
    }
    // Draft previews join lines with <br>; the edit sanitizer requires Bot API newlines.
    const text =
      preview.parseMode === "HTML" ? preview.text.replaceAll("<br>", "\n") : preview.text;
    await editMessageTelegram(turn.context.chatId, messageId, text, {
      ...target,
      linkPreview: false,
      ...(preview.richMessage ? { richMessage: preview.richMessage } : { textMode: "html" }),
    });
    return true;
  });
  // Edits run in order; a failed one is logged and never blocks the next.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = (work: () => Promise<unknown>) => {
    queue = queue.then(work).catch((error: unknown) => {
      turn.runtime.error?.(`telegram kept step list failed: ${formatErrorMessage(error)}`);
    });
  };
  return {
    showPlan: ({ steps, ...options }) =>
      enqueue(() => compositor.pushPlanProgress([...steps], options)),
    retire: () => {
      retired = true;
      compositor.cancel();
      enqueue(async () => {
        const deleted = await deleteMessageTelegram(turn.context.chatId, messageId, target);
        if (!deleted.ok) {
          // Telegram refuses to delete messages older than 48 hours; don't leave open steps showing.
          await editMessageTelegram(turn.context.chatId, messageId, "Step list closed.", target);
        }
      });
    },
  };
}

function canPushProgress(turn: Turn): boolean {
  return Boolean(
    turn.answerLane.stream &&
    !turn.isSuperseded() &&
    !turn.answerLane.finalized &&
    !turn.previewLifecycle.finalStarted,
  );
}

export async function canPushToolProgress(turn: Turn): Promise<boolean> {
  const verbose = await turn.verboseProgressActive();
  return !verbose && canPushProgress(turn);
}

function pushCompactionProgress(turn: Turn, phase: "start" | "complete" | "incomplete") {
  if (!turn.answerLane.stream || turn.answerLane.finalized || turn.previewLifecycle.finalStarted) {
    return Promise.resolve(false);
  }
  const label = {
    start: "Compacting context...",
    complete: "Compaction complete",
    incomplete: "Compaction incomplete",
  }[phase];
  return turn.progressCompositor.pushToolProgress(
    buildTelegramProgressLine("context-compaction", "🧹", label),
    { startImmediately: true, flush: true },
  );
}

export async function pushToolProgress(
  turn: Turn,
  line?: string | ChannelProgressDraftLine,
  options?: { toolName?: string; startImmediately?: boolean; id?: string },
): Promise<boolean> {
  if (!(await canPushToolProgress(turn))) {
    return false;
  }
  // Structured rows own detail; formatted callbacks only fill a missing keyed row.
  if (
    options?.id &&
    turn.progressCompositor
      .getSnapshot()
      .lines.some((entry) => typeof entry === "object" && entry.id === options.id)
  ) {
    return true;
  }
  return await turn.progressCompositor.pushToolProgress(
    typeof line === "string" ? buildTelegramTextToolProgressLine(line, options?.id) : line,
    options,
  );
}

export async function pushThinkingTokenProgress(
  turn: Turn,
  progressTokens: number,
): Promise<boolean> {
  return await pushToolProgress(
    turn,
    buildTelegramProgressLine(
      "reasoning:token-progress",
      "🧠",
      `Thinking… (~${Math.round(progressTokens)} tokens)`,
    ),
    { startImmediately: true },
  );
}

export async function handleToolStart(
  turn: Turn,
  payload: CallbackPayload<"onToolStart">,
): Promise<boolean> {
  const toolName = payload.name?.trim();
  const verbose = await turn.verboseProgressActive();
  let progressPromise: Promise<boolean> | undefined;
  if (canPushProgress(turn)) {
    if (!verbose) {
      progressPromise = turn.progressCompositor.pushToolEvent(payload);
    } else if (turn.streamMode === "progress" && isChannelProgressDraftWorkToolName(toolName)) {
      // Durable diagnostics replace tool rows, not the preamble's work gate.
      progressPromise = turn.progressCompositor.noteActivity();
    }
  }
  if (turn.statusReactionController && toolName) {
    await turn.statusReactionController.setTool(toolName);
  }
  return (await progressPromise) ?? false;
}

export async function handleCompactionStart(turn: Turn): Promise<boolean> {
  const progress = pushCompactionProgress(turn, "start");
  await turn.statusReactionController?.setCompacting();
  return await progress;
}

export async function handleCompactionEnd(
  turn: Turn,
  payload?: CallbackPayload<"onCompactionEnd">,
): Promise<boolean> {
  const progress = pushCompactionProgress(
    turn,
    payload?.completed === false ? "incomplete" : "complete",
  );
  turn.statusReactionController?.cancelPending();
  await turn.statusReactionController?.setThinking();
  return await progress;
}

export async function handleItemEvent(
  turn: Turn,
  payload: CallbackPayload<"onItemEvent">,
): Promise<boolean> {
  let rendered = false;
  await enqueueDraftEvent(turn, async () => {
    if (turn.previewLifecycle.finalStarted) {
      return;
    }
    if (
      payload.phase === "start" &&
      payload.kind === "tool" &&
      turn.answerLane.stream &&
      turn.streamMode !== "progress" &&
      !turn.activeAnswerDraftIsToolProgressOnly
    ) {
      // A new operation invalidates unaccepted answer text before its progress can render.
      await rotateAnswerLaneForNewMessage(turn);
      turn.progressCompositor.resetActivity();
    }
    rendered =
      (payload.kind === "preamble" ||
        payload.kind === "model-wait" ||
        (await canPushToolProgress(turn))) &&
      (await turn.progressCompositor.pushItemEvent(payload));
  });
  return rendered;
}

export async function handlePlanUpdate(
  turn: Turn,
  payload: CallbackPayload<"onPlanUpdate">,
): Promise<boolean> {
  return payload.phase === "update" && (await canPushToolProgress(turn))
    ? await turn.progressCompositor.pushPlanProgress(payload.steps, {
        explanation: payload.explanation,
        explanationFormat: payload.explanationFormat,
      })
    : false;
}
