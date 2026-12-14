import type { AnyChunk } from "@slack/types";
import type {
  ChannelProgressDraftCompositorSnapshot,
  ChannelProgressDraftLine,
} from "openclaw/plugin-sdk/channel-outbound";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { danger, logVerbose, warn } from "openclaw/plugin-sdk/runtime-env";
import { formatSlackError } from "../../errors.js";
import {
  buildSlackProgressStreamChunks,
  reconcileSlackNativeTaskChunks,
  resolveSlackNativeLineTaskId,
  resolveSlackReasoningTaskIndex,
  EMPTY_SLACK_NATIVE_STREAM_SNAPSHOT,
  SLACK_SUMMARY_TASK_ID,
  type SlackNativeStreamSnapshot,
  type SlackProgressFinalStatus,
  type SlackProgressSessionLink,
  type SlackSummaryActivity,
} from "../../progress-blocks.js";
import {
  SLACK_REASONING_CONTINUED_TITLE,
  SLACK_REASONING_ROLLED_TITLE,
  type SlackReasoningCardLine,
} from "../../progress-reasoning.js";
import { applyAppendOnlyStreamUpdate } from "../../stream-mode.js";
import { planSlackStreamUpdateFit } from "../../stream-size.js";
import {
  discardSlackStreamPendingText,
  SlackStreamMessageTooLongError,
  type SlackStreamSession,
} from "../../streaming.js";
import type { createSlackNativeProgressTransport } from "./dispatch-progress-native.js";
import {
  resolveNativeProgressLines,
  resolveNativeProgressNarration,
} from "./dispatch-progress-render.js";
import {
  planSlackMessageOpening,
  planSlackMessageRetirement,
  planSlackRolloverCloseout,
  resolveSlackRollReason,
  resolveThawedSlackRows,
  SlackChainPlanSteps,
} from "./dispatch-progress-stream-rows.js";
import type { SlackDispatchSetup } from "./dispatch-setup.js";
import type { SlackStreamingDeliveryRuntime } from "./dispatch-streaming.js";

// Rounds a send may take beyond what its queued work needs (a roll and an
// append per row at worst): msg_too_long retries, rotations and empty rounds.
const SLACK_STREAM_ROLLOVER_BASE_ROUNDS = 4;
// Sends a drain may run before cards still queued are placed directly.
const SLACK_STREAM_DRAIN_PASSES = 3;

type SlackNativeStreamUpdate = { text?: string; chunks?: AnyChunk[] };

/** Outcome of one send: whether anything reached Slack and whether work remains queued. */
type SlackNativeStreamSendResult = {
  sent: boolean;
  /** No card is queued and every row of the current draft is on a message. */
  settled: boolean;
};

type SlackStreamRollResult =
  | { rolled: false }
  | {
      rolled: true;
      /**
       * The closeout (new rows, narration) is on the finished message. False
       * means Slack rejected it: the content is still pending and goes to the
       * continuation.
       */
      closeoutDelivered: boolean;
    };

/**
 * Owns the current message's task/narration snapshot and continuation chain.
 * Rollover reuses interruption sealing: close the message, retain its thread,
 * and reconcile the continuation against a fresh message snapshot.
 */
export function createSlackNativeProgressStream(params: {
  delivery: SlackStreamingDeliveryRuntime;
  transport: ReturnType<typeof createSlackNativeProgressTransport>;
  replyPlan: SlackDispatchSetup["replyPlan"];
  runtime: SlackDispatchSetup["runtime"];
  /** Roll to continuation messages instead of overfilling or outliving one. */
  rollover: boolean;
  explicitTitle: string | undefined;
  maxLineChars: number;
  /** Quiet card: one summary row instead of a task per tool call. */
  summaryRow: boolean;
  /** What the quiet card's summary row shows while the turn runs. */
  resolveSummaryActivity: () => SlackSummaryActivity;
  getSnapshot: () => ChannelProgressDraftCompositorSnapshot;
  resolveTitle: (
    snapshot: ChannelProgressDraftCompositorSnapshot,
    completed?: boolean,
  ) => string | undefined;
  answerStatus: () => SlackProgressFinalStatus;
  resolveSessionLinks: () => readonly SlackProgressSessionLink[];
  /** Cards through `throughCard` are on a finished message. */
  onRolled: (throughCard: number) => void;
  /** Cards the reasoning runtime holds back because the current message cannot take them. */
  pendingRows: () => number;
  /**
   * Admits queued cards the current message can take; the compositor snapshot
   * then holds them. Undefined when a release is not possible right now: the
   * next paced send retries, or a drain places the queue itself.
   */
  releasePending: () => Promise<boolean | undefined>;
  /** Queued cards, for the last-resort path that places them without the compositor. */
  peekPendingLines: () => SlackReasoningCardLine[];
  markPendingPlaced: (lineIds: Iterable<string>) => void;
}) {
  const { delivery, transport, replyPlan, runtime } = params;
  // Plan title and task rows already delivered to the current stream message;
  // the reconciler diffs each snapshot against it and terminalizes ids that
  // drop out (plan shrinks, summary <-> plan source switches).
  let snapshot: SlackNativeStreamSnapshot = EMPTY_SLACK_NATIVE_STREAM_SNAPSHOT;
  let snapshotSession = delivery.streamSession;
  let narration = { rendered: "", source: "" };
  let completionSent = false;
  // Task ids delivered on earlier messages of this turn's chain.
  let rolledTaskIds = new Set<string>();
  // Running rows frozen on a message that overflowed, by task id, with the
  // rendered state they had then (title, status, details, output). They are
  // retired like delivered rows so continuations do not fill up with them
  // again, but a later result (a failure, output) changes that state and
  // thaws the row: it becomes eligible again and renders whole on the
  // current message with its result.
  let frozenRows = new Map<string, string>();
  // Own task id of the commentary row that took over the current message's
  // summary row; it retires with the message like the rows it shows.
  let summaryAliasTaskId: string | undefined;
  // Authored plan steps across the chain (see SlackChainPlanSteps).
  let planSteps = new SlackChainPlanSteps();
  let rolledMessages = 0;

  const resolveNarrationUpdate = (incoming: string | undefined) => {
    const next = applyAppendOnlyStreamUpdate({ incoming: incoming ?? "", ...narration });
    return {
      next,
      delta: next.changed ? next.rendered.slice(narration.rendered.length) : "",
    };
  };

  const commitNarration = (next: ReturnType<typeof resolveNarrationUpdate>["next"]) => {
    if (next.changed) {
      narration = next;
    }
  };

  // Rows for the current message: rows already delivered on an earlier
  // message of the chain are filtered out before the headline is chosen
  // (lines with their own id) and again by task id (content-keyed lines).
  // Frozen rows whose rendered state moved on carry a result; let them through again.
  const resolveCurrentMessageLines = (draft: ChannelProgressDraftCompositorSnapshot) => {
    const lines = resolveNativeProgressLines(draft, { commentaryRows: params.summaryRow });
    if (frozenRows.size > 0) {
      for (const id of resolveThawedSlackRows({
        lines,
        frozenRows,
        maxLineChars: params.maxLineChars,
        summaryRow: params.summaryRow,
      })) {
        frozenRows.delete(id);
        rolledTaskIds.delete(id);
      }
    }
    if (rolledTaskIds.size === 0) {
      return lines;
    }
    return lines.filter((line) => {
      const id = resolveSlackNativeLineTaskId(line);
      return !id || !rolledTaskIds.has(id);
    });
  };

  const buildCurrentMessageChunks = (build: {
    draft: ChannelProgressDraftCompositorSnapshot;
    completed?: boolean;
    finalInProgressStatus?: SlackProgressFinalStatus;
  }): AnyChunk[] | undefined => {
    const { draft } = build;
    const lines = resolveCurrentMessageLines(draft);
    // The first commentary row placed after the summary row takes it over,
    // and keeps it for the rest of the message.
    if (params.summaryRow && !summaryAliasTaskId && snapshot.tasks.has(SLACK_SUMMARY_TASK_ID)) {
      const firstCommentary = lines.find((line) => line.id?.startsWith("commentary:"));
      summaryAliasTaskId = firstCommentary && resolveSlackNativeLineTaskId(firstCommentary);
    }
    const chunks = buildSlackProgressStreamChunks({
      title: params.resolveTitle(draft, build.completed),
      lines,
      ...(summaryAliasTaskId ? { summaryAliasTaskId } : {}),
      plan: draft.plan,
      maxLineChars: params.maxLineChars,
      summaryRow: params.summaryRow,
      ...(params.summaryRow && !build.completed && !build.finalInProgressStatus
        ? { summaryActivity: params.resolveSummaryActivity() }
        : {}),
      ...(build.finalInProgressStatus
        ? {
            finalInProgressStatus: build.finalInProgressStatus,
            diffStat: draft.diffStat,
            sessionLinks: params.resolveSessionLinks(),
          }
        : {}),
      ...(rolledMessages > 0 ? { fallbackTitle: SLACK_REASONING_CONTINUED_TITLE } : {}),
    });
    if (rolledTaskIds.size === 0 && !planSteps.onMessage) {
      return chunks;
    }
    return chunks?.filter(
      (chunk) =>
        chunk.type !== "task_update" ||
        (!rolledTaskIds.has(chunk.id) && planSteps.admits(chunk.id)),
    );
  };

  /** Chunks for the queued cards, so an opening can hold room for them. */
  const pendingCardChunks = (): AnyChunk[] => {
    const lines = params.peekPendingLines();
    return lines.length === 0
      ? []
      : (buildSlackProgressStreamChunks({
          lines,
          maxLineChars: params.maxLineChars,
          summaryRow: params.summaryRow,
        }) ?? []);
  };

  /** Lets changed plan rows the continuation left out onto it, as far as they fit. */
  const admitUnshownPlanRows = (reserveText?: string, reserveFor?: AnyChunk[]) => {
    if (delivery.streamSession) {
      planSteps.admitUnshown({
        plan: params.getSnapshot().plan,
        ledger: delivery.streamLedger,
        ...(reserveText ? { reserveText } : {}),
        ...(reserveFor?.length ? { reserveFor } : {}),
        maxLineChars: params.maxLineChars,
        summaryRow: params.summaryRow,
      });
    }
  };

  const buildRunningChunks = (draft: ChannelProgressDraftCompositorSnapshot) =>
    buildCurrentMessageChunks({ draft });

  /** Queued cards plus plan steps the chain still owes a message. */
  const countOwedRows = (): number =>
    params.pendingRows() +
    (params.rollover && delivery.streamSession
      ? planSteps.countOwed({
          plan: params.getSnapshot().plan,
          maxLineChars: params.maxLineChars,
          summaryRow: params.summaryRow,
        })
      : 0);

  const buildCompletionChunks = (finalInProgressStatus: SlackProgressFinalStatus) => {
    const draft = params.getSnapshot();
    const lines = resolveCurrentMessageLines(draft);
    const narrationUpdate = resolveNarrationUpdate(
      resolveNativeProgressNarration(draft, { commentaryRows: params.summaryRow }),
    );
    const hasRetirableNativeTasks = [...snapshot.tasks.values()].some(
      (task) => task.status !== "complete" && task.status !== "error",
    );
    if (
      lines.length === 0 &&
      !draft.plan?.length &&
      !hasRetirableNativeTasks &&
      !draft.diffStat &&
      !narrationUpdate.delta &&
      params.resolveSessionLinks().length === 0
    ) {
      return undefined;
    }
    const completion = reconcileSlackNativeTaskChunks({
      previous: snapshot,
      finalStatus: finalInProgressStatus,
      chunks: buildCurrentMessageChunks({ draft, completed: true, finalInProgressStatus }),
    }).chunks;
    // Terminal appends, silent closeout, and queued rotation share this
    // snapshot: authored text still in the batch must reach the SDK before stop.
    return narrationUpdate.delta
      ? [{ type: "markdown_text" as const, text: narrationUpdate.delta }, ...(completion ?? [])]
      : completion;
  };

  const reportFailure = (err: unknown) => {
    runtime.error?.(
      danger(`slack-stream: native progress stream failed: ${formatSlackError(err)}, falling back`),
    );
    delivery.streamFailed = true;
  };

  const forgetCurrentMessage = () => {
    rolledMessages += 1;
    snapshot = EMPTY_SLACK_NATIVE_STREAM_SNAPSHOT;
    planSteps.onMessage = undefined;
    summaryAliasTaskId = undefined;
  };

  /** Records what a finished message keeps (see planSlackMessageRetirement), then forgets it. */
  const retireMessage = (retire: {
    previous: SlackNativeStreamSnapshot;
    full: AnyChunk[] | undefined;
    finished: SlackNativeStreamSnapshot;
    chunksRejected: boolean;
  }) => {
    const plan = planSlackMessageRetirement(retire);
    for (const id of plan.retiredTaskIds) {
      rolledTaskIds.add(id);
    }
    // The commentary row holding the summary row's id is on the message
    // only when its closeout landed; otherwise the continuation shows it.
    if (summaryAliasTaskId && !retire.chunksRejected) {
      rolledTaskIds.add(summaryAliasTaskId);
    }
    planSteps.retire((retire.chunksRejected ? retire.previous : retire.finished).tasks);
    for (const [id, state] of plan.frozenRows) {
      frozenRows.set(id, state);
    }
    params.onRolled(plan.rolledThroughCard);
    forgetCurrentMessage();
  };

  /**
   * The one place a continuation (or a turn's first message) is started.
   * Fits the opening under a fresh message's budget: the text (or, for
   * `reserveText`, room for text the caller appends right after), then rows in
   * order until the budget; rows that do not fit stay where they are for the
   * next round. Records only what Slack accepted.
   */
  const openMessage = async (open: {
    chunks: AnyChunk[] | undefined;
    text?: string;
    reserveText?: string;
    /** Rows to hold room for that follow the opening (queued cards). */
    reserveFor?: AnyChunk[];
    finalStatus?: SlackProgressFinalStatus;
  }): Promise<{
    accepted: boolean;
    textSent: boolean;
    admittedTaskIds: ReadonlySet<string>;
    /** Rows of the opening a fresh message could not take; they stay for the next round. */
    deferred: boolean;
  }> => {
    const planned = planSlackMessageOpening({
      ...open,
      continuation: rolledMessages > 0,
      shownPlanSteps: planSteps.shown,
      taskLimit: delivery.streamRowLimit,
    });
    const retainedThreadTs = delivery.interruptedThreadTs;
    const refused = {
      accepted: false,
      textSent: false,
      admittedTaskIds: new Set<string>(),
      deferred: false,
    };
    try {
      if (!(await transport.start(planned.update, retainedThreadTs))) {
        return refused;
      }
    } catch (err) {
      reportFailure(err);
      return refused;
    }
    if (!retainedThreadTs) {
      replyPlan.markSent();
    }
    snapshot = planned.snapshot;
    snapshotSession = delivery.streamSession;
    planSteps.onMessage = planned.planStepIds;
    return {
      accepted: true,
      textSent: planned.textSent,
      admittedTaskIds: planned.admittedTaskIds,
      deferred: planned.deferred,
    };
  };

  /**
   * Finishes the current stream message as one that continues below: the
   * rows it holds plus the admitted new rows, every running row marked
   * complete, the rolled plan title, optional narration text. Not rolled
   * when the stop failed (delivery then leaves streaming) or Slack's Stop
   * cancelled the turn (nothing more is written).
   */
  const rollMessage = async (roll: {
    previous: SlackNativeStreamSnapshot;
    full: AnyChunk[] | undefined;
    admittedTaskIds?: ReadonlySet<string>;
    text?: string;
    reason: string;
  }): Promise<SlackStreamRollResult> => {
    if (!delivery.streamSession) {
      return { rolled: false };
    }
    const finish = planSlackRolloverCloseout({
      ...roll,
      title: params.explicitTitle ?? SLACK_REASONING_ROLLED_TITLE,
    });
    const finishChunks: AnyChunk[] = [
      ...(roll.text ? [{ type: "markdown_text" as const, text: roll.text }] : []),
      ...(finish.chunks ?? []),
    ];
    const { size, taskCount } = delivery.streamLedger;
    const sealed = await delivery.sealStream(finishChunks);
    if (!sealed || delivery.streamFailed) {
      return { rolled: false };
    }
    retireMessage({
      previous: roll.previous,
      full: roll.full,
      finished: finish.snapshot,
      chunksRejected: sealed.chunksRejected,
    });
    logVerbose(
      `slack-stream: native progress message ${rolledMessages} rolled (${resolveSlackRollReason(roll, delivery.streamLedger)}; ${size} size units, ${taskCount} rows${sealed.chunksRejected ? "; closeout rejected, carried over" : ""}); continuing in a new message`,
    );
    return { rolled: true, closeoutDelivered: !sealed.chunksRejected };
  };

  /**
   * Sends the latest draft and queued cards, rolling on size, rows or age.
   * A msg_too_long rejection gets one rollover retry. Settled means every
   * draft row has reached a message and no card remains queued.
   */
  const send = async (): Promise<SlackNativeStreamSendResult> => {
    let sent = false;
    let tooLongRetried = false;
    // Bound from the work in hand: each queued card or unsent row needs at
    // most one roll and one append.
    const unsentRows = params.rollover
      ? (buildRunningChunks(params.getSnapshot()) ?? []).filter(
          (chunk) => chunk.type === "task_update" && !snapshot.tasks.has(chunk.id),
        ).length
      : 0;
    const maxRounds = SLACK_STREAM_ROLLOVER_BASE_ROUNDS + 2 * (countOwedRows() + unsentRows);
    for (let round = 0; round < maxRounds; round += 1) {
      if (delivery.streamSession?.stoppedBySlack) {
        return { sent, settled: true };
      }
      await delivery.rotateInterruptedStream();
      if (snapshotSession !== delivery.streamSession) {
        // Task IDs belong to the stream that rendered them, even when another
        // delivery path consumed the interruption before this progress update.
        snapshot = EMPTY_SLACK_NATIVE_STREAM_SNAPSHOT;
      }
      const released = params.rollover ? await params.releasePending() : false;
      const draft = params.getSnapshot();
      const narrationUpdate = resolveNarrationUpdate(
        resolveNativeProgressNarration(draft, { commentaryRows: params.summaryRow }),
      );
      let text = narrationUpdate.delta;
      if (text) {
        delivery.pendingTextIsProgress = true;
      }
      const commitText = () => {
        commitNarration(narrationUpdate.next);
        text = "";
      };
      const hadSession = Boolean(delivery.streamSession);
      if (params.rollover) {
        admitUnshownPlanRows(text, pendingCardChunks());
      }
      const previous = snapshot;
      const full = buildRunningChunks(draft);
      const reconciled = reconcileSlackNativeTaskChunks({ previous, chunks: full });
      const chunks = reconciled.chunks;
      const pending = params.rollover ? params.pendingRows() : 0;
      if (params.rollover && hadSession && delivery.streamLedger.expiring) {
        // Slack closes a stream about ten minutes after it started, however
        // recently it was appended to: finish this message with the rows it
        // holds and continue on a fresh one, even when nothing else changed.
        if (!(await rollMessage({ previous, full, reason: "age" })).rolled) {
          return { sent, settled: false };
        }
        sent = true;
        continue;
      }
      if (!chunks?.length && !text) {
        // Roll for plan steps the chain owes a message, and for queued cards
        // when this send could release them; otherwise leave the cards to the
        // next paced send.
        const owed = params.rollover ? countOwedRows() : 0;
        if (!hadSession || (owed === pending && (pending === 0 || released === undefined))) {
          return { sent, settled: owed === 0 };
        }
        // Nothing more for this message and work still waiting: continue below.
        if (!(await rollMessage({ previous, full, reason: "budget" })).rolled) {
          return { sent, settled: false };
        }
        sent = true;
        continue;
      }
      if (params.rollover && !hadSession) {
        const opened = await openMessage({
          chunks: full,
          ...(text ? { text } : {}),
          reserveFor: pendingCardChunks(),
        });
        if (!opened.accepted) {
          return { sent, settled: false };
        }
        if (opened.textSent) {
          commitText();
        }
        sent = true;
        // Content arriving during the Slack call waits for the next paced
        // send; queued cards and rows the opening had to defer (tool or plan
        // rows the compositor admitted past a message) keep this one going.
        if (countOwedRows() === 0 && !opened.deferred) {
          return { sent: true, settled: true };
        }
        continue;
      }
      const update: SlackNativeStreamUpdate = {
        ...(text ? { text } : {}),
        ...(chunks?.length ? { chunks } : {}),
      };
      const fit = params.rollover
        ? planSlackStreamUpdateFit(delivery.streamLedger, update)
        : undefined;
      if (fit && !fit.fits) {
        // Rows past the budget (tool or plan rows the compositor admitted on
        // its own): finish this message with the rows that fit and continue.
        const roll = await rollMessage({
          previous,
          full,
          admittedTaskIds: fit.admittedTaskIds,
          ...(fit.textFits && text ? { text } : {}),
          reason: "budget",
        });
        if (!roll.rolled) {
          return { sent, settled: false };
        }
        // Narration Slack rejected with the closeout stays pending for the continuation.
        if (fit.textFits && roll.closeoutDelivered) {
          commitText();
        }
        sent = true;
        continue;
      }
      try {
        const retainedThreadTs = delivery.interruptedThreadTs;
        const accepted = hadSession
          ? await transport.append(update)
          : await transport.start(update, retainedThreadTs);
        if (accepted === "rotated") {
          // The caller must reconcile a full snapshot for the replacement stream.
          continue;
        }
        if (!accepted) {
          return { sent, settled: false };
        }
        // Commit transport identity and task state together. Buffered or failed
        // chunks must leave the identical render eligible for another attempt.
        if (!hadSession && !retainedThreadTs) {
          replyPlan.markSent();
        }
        snapshotSession = delivery.streamSession;
        commitText();
        if (chunks?.length) {
          snapshot = reconciled.snapshot;
        }
        sent = true;
        if (!params.rollover || countOwedRows() === 0) {
          return { sent: true, settled: true };
        }
      } catch (err) {
        if (params.rollover && !tooLongRetried && err instanceof SlackStreamMessageTooLongError) {
          tooLongRetried = true;
          runtime.log?.(
            warn(
              `slack-stream: Slack rejected a progress update with msg_too_long at ${delivery.streamLedger.size} size units; continuing in a new message`,
            ),
          );
          // The SDK kept the rejected text; the rolled message's stop would
          // flush it there while `text` is sent again on the continuation.
          if (delivery.streamSession) {
            discardSlackStreamPendingText(delivery.streamSession);
          }
          if (!(await rollMessage({ previous, full, reason: "msg_too_long" })).rolled) {
            return { sent, settled: false };
          }
          continue;
        }
        const lost = delivery.streamSession;
        if (params.rollover && hadSession && lost?.stopped && !lost.stoppedBySlack) {
          // Slack ended the stream under us (it expired, or the response was
          // lost): the message cannot take anything more, so no stop is sent.
          // Continue on a new message below with what this one did not get.
          runtime.log?.(
            warn(
              `slack-stream: native progress stream ended mid-turn (${formatSlackError(err)}); continuing in a new message`,
            ),
          );
          discardSlackStreamPendingText(lost);
          if (!(await rollMessage({ previous, full, reason: "stream lost" })).rolled) {
            return { sent, settled: false };
          }
          continue;
        }
        reportFailure(err);
        return { sent, settled: false };
      }
    }
    return { sent, settled: false };
  };

  /**
   * Finishes the current message as rolled and opens the continuation with
   * the rows that carry over and room for the text the caller appends next,
   * so streamed text can go on there. Used before narration that would not
   * fit and after Slack rejected narration.
   */
  const rollForNarration = async (
    reserveText: string,
    rejected?: SlackStreamSession,
  ): Promise<boolean> => {
    if (rejected) {
      discardSlackStreamPendingText(rejected);
    }
    const draft = params.getSnapshot();
    const roll = await rollMessage({
      previous: snapshot,
      full: buildRunningChunks(draft),
      reason: rejected ? "msg_too_long" : delivery.streamLedger.expiring ? "age" : "budget",
    });
    if (!roll.rolled) {
      return false;
    }
    const opened = await openMessage({
      chunks: buildRunningChunks(draft),
      reserveText,
      reserveFor: pendingCardChunks(),
    });
    return opened.accepted;
  };

  /**
   * The answer would not fit under the think on this message. Close the
   * message as the finished think (its completion chunks and summary title)
   * and leave no session, so the answer streams as its own message in the
   * same thread. Also the retry path when Slack rejects the answer itself.
   */
  const finishBeforeAnswer = async (rejected?: SlackStreamSession): Promise<boolean> => {
    if (!delivery.streamSession) {
      return false;
    }
    if (rejected) {
      discardSlackStreamPendingText(rejected);
    }
    const draft = params.getSnapshot();
    const previous = snapshot;
    const finalStatus = params.answerStatus();
    const completion = completionSent ? undefined : buildCompletionChunks(finalStatus);
    const size = delivery.streamLedger.size;
    const reason = rejected ? "msg_too_long" : delivery.streamLedger.expiring ? "age" : "budget";
    const sealed = await delivery.sealStream(completion);
    if (!sealed || delivery.streamFailed) {
      return false;
    }
    if (completion?.length && sealed.chunksRejected) {
      // The think's closeout did not land: the message closed without its
      // summary title, terminal rows and receipt. Continue the chain with a
      // message that carries them, so the answer streams under the finished
      // think as it would have here.
      retireMessage({
        previous,
        full: buildRunningChunks(draft),
        finished: previous,
        chunksRejected: true,
      });
      const narrationUpdate = resolveNarrationUpdate(
        resolveNativeProgressNarration(draft, { commentaryRows: params.summaryRow }),
      );
      const opened = await openMessage({
        chunks: buildCurrentMessageChunks({
          draft,
          completed: true,
          finalInProgressStatus: finalStatus,
        }),
        ...(narrationUpdate.delta ? { text: narrationUpdate.delta } : {}),
        finalStatus,
      });
      if (!opened.accepted) {
        return false;
      }
      if (opened.textSent) {
        commitNarration(narrationUpdate.next);
      }
      completionSent = true;
      logVerbose(
        `slack-stream: native progress message finished at ${size} size units (${reason}); Slack rejected its closeout, carried to the message that streams the answer`,
      );
      return true;
    }
    if (completion?.length) {
      completionSent = true;
    }
    forgetCurrentMessage();
    logVerbose(
      `slack-stream: native progress message finished at ${size} size units (${reason}); streaming the answer as a new message`,
    );
    return true;
  };

  /**
   * Last resort for cards still queued after sends settled nothing (the
   * compositor refused a release): place them straight from the queue on
   * budgeted messages, so no closeout carries them. The terminal reconcile
   * settles their status.
   */
  const placePendingRemainder = async (): Promise<void> => {
    let guard = params.pendingRows() + 1;
    while (
      params.pendingRows() > 0 &&
      guard-- > 0 &&
      !delivery.streamFailed &&
      !delivery.streamSession?.stoppedBySlack
    ) {
      const lines = params.peekPendingLines();
      const draft = params.getSnapshot();
      if (
        delivery.streamSession &&
        !(
          await rollMessage({
            previous: snapshot,
            full: buildRunningChunks(draft),
            reason: "budget",
          })
        ).rolled
      ) {
        return;
      }
      const opened = await openMessage({
        chunks: buildRunningChunks({ ...draft, lines: [...draft.lines, ...lines] }),
      });
      if (!opened.accepted) {
        return;
      }
      const placed: string[] = [];
      for (const id of opened.admittedTaskIds) {
        const card = resolveSlackReasoningTaskIndex(id);
        if (card !== undefined) {
          placed.push(`reasoning:${card}`);
        }
      }
      if (placed.length === 0) {
        return;
      }
      params.markPendingPlaced(placed);
    }
  };

  /**
   * Drains through the compositor first, then places cards it refused directly
   * on budgeted messages. Closeout must never bypass this admission budget.
   */
  const drain = async (): Promise<void> => {
    if (!params.rollover || !delivery.streamSession) {
      return;
    }
    for (let pass = 0; pass < SLACK_STREAM_DRAIN_PASSES; pass += 1) {
      if (
        delivery.streamFailed ||
        delivery.streamSession?.stoppedBySlack ||
        (await send()).settled
      ) {
        return;
      }
    }
    await placePendingRemainder();
  };

  return {
    get snapshot() {
      return snapshot;
    },
    get narrationRenderedText() {
      return narration.rendered;
    },
    get completionSent() {
      return completionSent;
    },
    set completionSent(value: boolean) {
      completionSent = value;
    },
    resolveNarrationUpdate,
    commitNarration,
    buildCompletionChunks,
    send,
    /** Per-turn reset: the next message starts a new chain. */
    reset() {
      snapshot = EMPTY_SLACK_NATIVE_STREAM_SNAPSHOT;
      summaryAliasTaskId = undefined;
      narration = { rendered: "", source: "" };
      completionSent = false;
      rolledTaskIds = new Set();
      frozenRows = new Map();
      planSteps = new SlackChainPlanSteps();
      rolledMessages = 0;
    },
    /** Makes room for streamed narration; false when the stream is lost. */
    async ensureRoomForNarration(delta: string): Promise<boolean> {
      if (
        !params.rollover ||
        !delivery.streamSession ||
        delivery.streamFailed ||
        (!delivery.streamLedger.expiring &&
          planSlackStreamUpdateFit(delivery.streamLedger, { text: delta }).textFits)
      ) {
        return true;
      }
      return await rollForNarration(delta);
    },
    retryNarrationOnNewMessage: async (rejected: SlackStreamSession): Promise<boolean> => {
      runtime.log?.(
        warn(
          `slack-stream: Slack rejected streamed text with msg_too_long at ${delivery.streamLedger.size} size units; retrying in a new message`,
        ),
      );
      return await rollForNarration(rejected.pendingText, rejected);
    },
    /**
     * Whether the message being built can take one more row on top of the
     * rows already admitted for it (sent or not), rows and size.
     */
    admitsRow(line: ChannelProgressDraftLine): boolean {
      if (!params.rollover) {
        return true;
      }
      const draft = params.getSnapshot();
      const chunks = buildRunningChunks({ ...draft, lines: [...draft.lines, line] });
      return planSlackStreamUpdateFit(
        delivery.streamSession ? delivery.streamLedger : delivery.streamLedger.fresh(),
        { chunks },
      ).fits;
    },
    /**
     * Rows still queued behind the pacing loop when the turn ends go out
     * budgeted, rolling as needed, before any closeout: a completion append
     * or stop carrying them could pass Slack's size or its 50-row plan block.
     */
    async drainBeforeClose(): Promise<void> {
      await drain();
      admitUnshownPlanRows();
    },
    /**
     * Closeout (statuses, title, rows still queued behind the cancelled pacing
     * loop) and the answer share the message. When they would not fit, send
     * the queued rows first, rolling as needed; if the answer still does not
     * fit, finish the think here so the answer streams on its own.
     */
    async prepareForAnswer(payload: ReplyPayload): Promise<void> {
      if (!params.rollover || !delivery.streamSession || delivery.streamSession.stoppedBySlack) {
        return;
      }
      const answer = `\n${resolveSendableOutboundReplyParts(payload).trimmedText}`;
      const answerFits = () =>
        planSlackStreamUpdateFit(delivery.streamLedger, {
          text: answer,
          chunks: buildCompletionChunks(params.answerStatus()),
        }).fits;
      // Queued cards go out first, whatever the answer needs; otherwise the
      // closeout and the answer share the message when they fit.
      if (params.pendingRows() > 0) {
        await drain();
      }
      admitUnshownPlanRows(answer);
      if (!delivery.streamSession || delivery.streamFailed) {
        return;
      }
      if (delivery.streamLedger.expiring) {
        // The answer would outlive the stream: it streams as its own message.
        await finishBeforeAnswer();
        return;
      }
      if (answerFits()) {
        return;
      }
      await drain();
      admitUnshownPlanRows(answer);
      if (delivery.streamSession && !delivery.streamFailed && !answerFits()) {
        await finishBeforeAnswer();
      }
    },
    retryAnswerOnNewMessage: async (rejected: SlackStreamSession): Promise<boolean> => {
      runtime.log?.(
        warn(
          `slack-stream: Slack rejected the answer with msg_too_long at ${delivery.streamLedger.size} size units; retrying as a new message`,
        ),
      );
      return await finishBeforeAnswer(rejected);
    },
  };
}
