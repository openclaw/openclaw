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
  buildSlackStoppedProgressChunks,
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

const SLACK_STREAM_ROLLOVER_BASE_ROUNDS = 4;
const SLACK_STREAM_DRAIN_PASSES = 3;

type SlackNativeStreamUpdate = { text?: string; chunks?: AnyChunk[] };

type SlackNativeStreamSendResult = {
  sent: boolean;
  settled: boolean;
};

type SlackStreamRollResult =
  | { rolled: false }
  | {
      rolled: true;
      closeoutDelivered: boolean;
    };

export function createSlackNativeProgressStream(params: {
  delivery: SlackStreamingDeliveryRuntime;
  transport: ReturnType<typeof createSlackNativeProgressTransport>;
  replyPlan: SlackDispatchSetup["replyPlan"];
  runtime: SlackDispatchSetup["runtime"];
  rollover: boolean;
  explicitTitle: string | undefined;
  maxLineChars: number;
  summaryRow: boolean;
  resolveSummaryActivity: () => SlackSummaryActivity;
  getSnapshot: () => ChannelProgressDraftCompositorSnapshot;
  resolveTitle: (
    snapshot: ChannelProgressDraftCompositorSnapshot,
    completed?: boolean,
  ) => string | undefined;
  answerStatus: () => SlackProgressFinalStatus;
  resolveSessionLinks: () => readonly SlackProgressSessionLink[];
  onRolled: (throughCard: number) => void;
  pendingRows: () => number;
  releasePending: () => Promise<boolean | undefined>;
  peekPendingLines: () => SlackReasoningCardLine[];
  markPendingPlaced: (lineIds: Iterable<string>) => void;
}) {
  const { delivery, transport, replyPlan, runtime } = params;
  let acceptedCard:
    | { session: SlackStreamSession; snapshot: SlackNativeStreamSnapshot }
    | undefined;
  const currentSnapshot = () =>
    acceptedCard && acceptedCard.session === delivery.streamSession
      ? acceptedCard.snapshot
      : EMPTY_SLACK_NATIVE_STREAM_SNAPSHOT;
  let narration = { rendered: "", source: "" };
  let completionSent = false;
  let rolledTaskIds = new Set<string>();
  let frozenRows = new Map<string, string>();
  let summaryAliasTaskId: string | undefined;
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
    if (
      params.summaryRow &&
      !summaryAliasTaskId &&
      currentSnapshot().tasks.has(SLACK_SUMMARY_TASK_ID)
    ) {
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

  const countOwedRows = (): number =>
    params.pendingRows() +
    (params.rollover && delivery.streamSession
      ? planSteps.countOwed({
          plan: params.getSnapshot().plan,
          maxLineChars: params.maxLineChars,
          summaryRow: params.summaryRow,
        })
      : 0);

  const planCompletion = (finalInProgressStatus: SlackProgressFinalStatus) => {
    const session = delivery.streamSession;
    const previous = currentSnapshot();
    const draft = params.getSnapshot();
    const lines = resolveCurrentMessageLines(draft);
    const narrationUpdate = resolveNarrationUpdate(
      resolveNativeProgressNarration(draft, { commentaryRows: params.summaryRow }),
    );
    const hasRetirableNativeTasks = [...previous.tasks.values()].some(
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
    const { chunks, snapshot: completed } = reconcileSlackNativeTaskChunks({
      previous,
      finalStatus: finalInProgressStatus,
      chunks: buildCurrentMessageChunks({ draft, completed: true, finalInProgressStatus }),
    });
    return {
      chunks: narrationUpdate.delta
        ? [{ type: "markdown_text" as const, text: narrationUpdate.delta }, ...(chunks ?? [])]
        : chunks,
      commit() {
        commitSnapshot(completed, draft, session);
        commitNarration(narrationUpdate.next);
        completionSent = true;
      },
    };
  };

  const buildCompletionChunks = (status: SlackProgressFinalStatus) =>
    planCompletion(status)?.chunks;

  const reportFailure = (err: unknown) => {
    runtime.error?.(
      danger(`slack-stream: native progress stream failed: ${formatSlackError(err)}, falling back`),
    );
    delivery.streamFailed = true;
  };

  const forgetCurrentMessage = () => {
    rolledMessages += 1;
    acceptedCard = undefined;
    planSteps.onMessage = undefined;
    summaryAliasTaskId = undefined;
  };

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

  const commitSnapshot = (
    accepted: SlackNativeStreamSnapshot,
    draft: ChannelProgressDraftCompositorSnapshot,
    session = delivery.streamSession,
  ) => {
    if (!session || (!accepted.planTitle && accepted.tasks.size === 0)) {
      acceptedCard = undefined;
      return;
    }
    const summaryIsCommentary =
      summaryAliasTaskId !== undefined &&
      accepted.tasks.has(SLACK_SUMMARY_TASK_ID) &&
      draft.lines.some(
        (line) =>
          typeof line === "object" &&
          line.id?.startsWith("commentary:") &&
          resolveSlackNativeLineTaskId(line) === summaryAliasTaskId,
      );
    acceptedCard = {
      session,
      snapshot: summaryIsCommentary ? { ...accepted, summaryIsCommentary } : accepted,
    };
  };

  const openMessage = async (open: {
    draft: ChannelProgressDraftCompositorSnapshot;
    chunks: AnyChunk[] | undefined;
    text?: string;
    reserveText?: string;
    reserveFor?: AnyChunk[];
    finalStatus?: SlackProgressFinalStatus;
  }): Promise<{
    accepted: boolean;
    textSent: boolean;
    admittedTaskIds: ReadonlySet<string>;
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
    commitSnapshot(
      planned.update.chunks.length ? planned.snapshot : EMPTY_SLACK_NATIVE_STREAM_SNAPSHOT,
      open.draft,
    );
    planSteps.onMessage = planned.planStepIds;
    return {
      accepted: true,
      textSent: planned.textSent,
      admittedTaskIds: planned.admittedTaskIds,
      deferred: planned.deferred,
    };
  };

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

  const send = async (): Promise<SlackNativeStreamSendResult> => {
    let sent = false;
    let tooLongRetried = false;
    const unsentRows = params.rollover
      ? (buildRunningChunks(params.getSnapshot()) ?? []).filter(
          (chunk) => chunk.type === "task_update" && !currentSnapshot().tasks.has(chunk.id),
        ).length
      : 0;
    const maxRounds = SLACK_STREAM_ROLLOVER_BASE_ROUNDS + 2 * (countOwedRows() + unsentRows);
    for (let round = 0; round < maxRounds; round += 1) {
      if (delivery.streamSession?.stoppedBySlack) {
        return { sent, settled: true };
      }
      await delivery.rotateInterruptedStream();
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
      const previous = currentSnapshot();
      const full = buildRunningChunks(draft);
      const reconciled = reconcileSlackNativeTaskChunks({ previous, chunks: full });
      const chunks = reconciled.chunks;
      const pending = params.rollover ? params.pendingRows() : 0;
      if (params.rollover && hadSession && delivery.streamLedger.expiring) {
        if (!(await rollMessage({ previous, full, reason: "age" })).rolled) {
          return { sent, settled: false };
        }
        sent = true;
        continue;
      }
      if (!chunks?.length && !text) {
        const owed = params.rollover ? countOwedRows() : 0;
        if (!hadSession || (owed === pending && (pending === 0 || released === undefined))) {
          return { sent, settled: owed === 0 };
        }
        if (!(await rollMessage({ previous, full, reason: "budget" })).rolled) {
          return { sent, settled: false };
        }
        sent = true;
        continue;
      }
      if (params.rollover && !hadSession) {
        const opened = await openMessage({
          draft,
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
          continue;
        }
        if (!accepted) {
          return { sent, settled: false };
        }
        if (!hadSession && !retainedThreadTs) {
          replyPlan.markSent();
        }
        commitText();
        if (chunks?.length) {
          commitSnapshot(reconciled.snapshot, draft);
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

  const rollForNarration = async (
    reserveText: string,
    rejected?: SlackStreamSession,
  ): Promise<boolean> => {
    if (rejected) {
      discardSlackStreamPendingText(rejected);
    }
    const draft = params.getSnapshot();
    const roll = await rollMessage({
      previous: currentSnapshot(),
      full: buildRunningChunks(draft),
      reason: rejected ? "msg_too_long" : delivery.streamLedger.expiring ? "age" : "budget",
    });
    if (!roll.rolled) {
      return false;
    }
    const opened = await openMessage({
      draft,
      chunks: buildRunningChunks(draft),
      reserveText,
      reserveFor: pendingCardChunks(),
    });
    return opened.accepted;
  };

  const finishBeforeAnswer = async (rejected?: SlackStreamSession): Promise<boolean> => {
    if (!delivery.streamSession) {
      return false;
    }
    if (rejected) {
      discardSlackStreamPendingText(rejected);
    }
    const draft = params.getSnapshot();
    const previous = currentSnapshot();
    const finalStatus = params.answerStatus();
    const completion = completionSent ? undefined : buildCompletionChunks(finalStatus);
    const size = delivery.streamLedger.size;
    const reason = rejected ? "msg_too_long" : delivery.streamLedger.expiring ? "age" : "budget";
    const sealed = await delivery.sealStream(completion);
    if (!sealed || delivery.streamFailed) {
      return false;
    }
    if (completion?.length && sealed.chunksRejected) {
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
        draft,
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
            previous: currentSnapshot(),
            full: buildRunningChunks(draft),
            reason: "budget",
          })
        ).rolled
      ) {
        return;
      }
      const remainder = { ...draft, lines: [...draft.lines, ...lines] };
      const opened = await openMessage({ draft: remainder, chunks: buildRunningChunks(remainder) });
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
      return currentSnapshot();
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
    planCompletion,
    buildCompletionChunks,
    buildStoppedChunks() {
      return acceptedCard && acceptedCard.session === delivery.streamSession
        ? buildSlackStoppedProgressChunks(acceptedCard.snapshot, params.explicitTitle)
        : undefined;
    },
    send,
    reset() {
      acceptedCard = undefined;
      summaryAliasTaskId = undefined;
      narration = { rendered: "", source: "" };
      completionSent = false;
      rolledTaskIds = new Set();
      frozenRows = new Map();
      planSteps = new SlackChainPlanSteps();
      rolledMessages = 0;
    },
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
    async drainBeforeClose(): Promise<void> {
      await drain();
      admitUnshownPlanRows();
    },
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
      if (params.pendingRows() > 0) {
        await drain();
      }
      admitUnshownPlanRows(answer);
      if (!delivery.streamSession || delivery.streamFailed) {
        return;
      }
      if (delivery.streamLedger.expiring) {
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
