import type { AnyChunk, TaskUpdateChunk } from "@slack/types";
import type { AgentPlanStep, ChannelProgressDraftLine } from "openclaw/plugin-sdk/channel-outbound";
import {
  buildSlackProgressStreamChunks,
  EMPTY_SLACK_NATIVE_STREAM_SNAPSHOT,
  reconcileSlackNativeTaskChunks,
  resolveSlackNativeLineTaskId,
  resolveSlackReasoningTaskIndex,
  type SlackNativeStreamSnapshot,
  type SlackProgressFinalStatus,
} from "../../progress-blocks.js";
import { SLACK_REASONING_CONTINUED_TITLE } from "../../progress-reasoning.js";
import { planSlackStreamUpdateFit, SlackStreamMessageLedger } from "../../stream-size.js";

function isSlackTurnScopedTaskId(id: string): boolean {
  return isSlackPlanStepTaskId(id) || id.startsWith("openclaw");
}

function isSlackPlanStepTaskId(id: string): boolean {
  return id.startsWith("plan_step_");
}

function isTaskUpdate(chunk: AnyChunk): chunk is TaskUpdateChunk {
  return chunk.type === "task_update";
}

export type SlackShownPlanSteps = Map<string, string>;

function resolveSlackPlanStepRendering(row: {
  title: string;
  status: TaskUpdateChunk["status"];
  details?: string;
  output?: string;
}): string {
  return JSON.stringify([row.title, row.status, row.details ?? "", row.output ?? ""]);
}

function isSlackPlanStepUnshown(row: TaskUpdateChunk, shown: SlackShownPlanSteps): boolean {
  return shown.get(row.id) !== resolveSlackPlanStepRendering(row);
}

function buildSlackPlanRows(plan: SlackPlanRowsSource): TaskUpdateChunk[] {
  return (buildSlackProgressStreamChunks({ lines: [], ...plan }) ?? []).filter(
    (chunk): chunk is TaskUpdateChunk => isTaskUpdate(chunk) && isSlackPlanStepTaskId(chunk.id),
  );
}

function prioritizeSlackPlanRows(
  rows: readonly TaskUpdateChunk[],
  shown: SlackShownPlanSteps,
): TaskUpdateChunk[] {
  const rank = (row: TaskUpdateChunk) =>
    row.status === "in_progress" ? 0 : row.status === "complete" ? 2 : 1;
  return rows
    .map((row, index) => ({ row, index }))
    .filter((entry) => isSlackPlanStepUnshown(entry.row, shown))
    .toSorted(
      (left, right) =>
        rank(left.row) - rank(right.row) ||
        Number(shown.has(left.row.id)) - Number(shown.has(right.row.id)) ||
        left.index - right.index,
    )
    .map((entry) => entry.row);
}

function budgetSlackContinuationOpening(open: {
  chunks: readonly AnyChunk[];
  reserveFor: readonly AnyChunk[];
  text?: string;
  shownPlanSteps: SlackShownPlanSteps;
  taskLimit: number;
}): {
  chunks: AnyChunk[];
  planStepIds: Set<string>;
  deferred: boolean;
} {
  const planRows: TaskUpdateChunk[] = [];
  const otherRows: TaskUpdateChunk[] = [];
  const rest: AnyChunk[] = [];
  for (const chunk of open.chunks) {
    if (!isTaskUpdate(chunk)) {
      rest.push(chunk);
    } else if (isSlackPlanStepTaskId(chunk.id)) {
      planRows.push(chunk);
    } else {
      otherRows.push(chunk);
    }
  }
  const present = new Set(open.chunks.flatMap((chunk) => (isTaskUpdate(chunk) ? [chunk.id] : [])));
  const reserved = open.reserveFor.filter(
    (chunk): chunk is TaskUpdateChunk => isTaskUpdate(chunk) && !present.has(chunk.id),
  );
  const fresh = new SlackStreamMessageLedger(open.taskLimit);
  fresh.recordText(open.text);
  const workFit = planSlackStreamUpdateFit(fresh, {
    chunks: [...rest, ...otherRows, ...reserved],
  });
  const fit = planSlackStreamUpdateFit(fresh, {
    chunks: [
      ...rest,
      ...otherRows.filter((row) => workFit.admittedTaskIds.has(row.id)),
      ...reserved.filter((row) => workFit.admittedTaskIds.has(row.id)),
      ...prioritizeSlackPlanRows(planRows, open.shownPlanSteps),
    ],
  });
  const admittedPlan = planRows.filter((row) => fit.admittedTaskIds.has(row.id));
  return {
    chunks: [
      ...rest,
      ...admittedPlan,
      ...otherRows.filter((row) => workFit.admittedTaskIds.has(row.id)),
    ],
    planStepIds: new Set(admittedPlan.map((row) => row.id)),
    deferred: otherRows.some((row) => workFit.deferredTaskIds.has(row.id)),
  };
}

export function planSlackRolloverCloseout(roll: {
  previous: SlackNativeStreamSnapshot;
  full: AnyChunk[] | undefined;
  admittedTaskIds?: ReadonlySet<string>;
  title: string;
}) {
  const realKept: AnyChunk[] = [{ type: "plan_update", title: roll.title }];
  const closeoutKept: AnyChunk[] = [{ type: "plan_update", title: roll.title }];
  for (const chunk of roll.full ?? []) {
    if (chunk.type !== "task_update") {
      continue;
    }
    const alreadyShown = roll.previous.tasks.has(chunk.id);
    const newlyAdmitted = !alreadyShown && Boolean(roll.admittedTaskIds?.has(chunk.id));
    if (!alreadyShown && !newlyAdmitted) {
      continue;
    }
    if (newlyAdmitted && chunk.status === "pending") {
      continue;
    }
    const previousTask = roll.previous.tasks.get(chunk.id);
    if (chunk.status === "pending" && previousTask) {
      const keptRow: TaskUpdateChunk = {
        type: "task_update",
        id: chunk.id,
        title: previousTask.title,
        status: previousTask.status === "in_progress" ? "complete" : previousTask.status,
        ...(previousTask.details?.source ? { details: previousTask.details.source } : {}),
        ...(previousTask.output?.source ? { output: previousTask.output.source } : {}),
      };
      realKept.push(keptRow);
      closeoutKept.push(
        keptRow.status === "pending" ? { ...keptRow, status: "complete" } : keptRow,
      );
    } else {
      realKept.push(chunk.status === "in_progress" ? { ...chunk, status: "complete" } : chunk);
      closeoutKept.push(
        chunk.status === "in_progress" || chunk.status === "pending"
          ? { ...chunk, status: "complete" }
          : chunk,
      );
    }
  }
  const { snapshot } = reconcileSlackNativeTaskChunks({
    previous: roll.previous,
    finalStatus: "complete",
    chunks: realKept,
  });
  const { chunks } = reconcileSlackNativeTaskChunks({
    previous: roll.previous,
    finalStatus: "complete",
    chunks: closeoutKept,
  });
  return { chunks, snapshot };
}

export function resolveSlackRollReason(
  roll: { reason: string; admittedTaskIds?: ReadonlySet<string> },
  ledger: SlackStreamMessageLedger,
): string {
  const unrecorded = [...(roll.admittedTaskIds ?? [])].filter((id) => !ledger.hasTask(id)).length;
  return roll.reason === "budget" && ledger.taskCount + unrecorded >= ledger.taskLimit
    ? "rows"
    : roll.reason;
}

function resolveSlackFrozenRowState(chunk: AnyChunk): string | undefined {
  return chunk.type === "task_update"
    ? JSON.stringify([chunk.status, chunk.details ?? "", chunk.output ?? ""])
    : undefined;
}

export function resolveThawedSlackRows(params: {
  lines: readonly ChannelProgressDraftLine[];
  frozenRows: ReadonlyMap<string, string>;
  maxLineChars: number;
  summaryRow: boolean;
}): string[] {
  const frozenLines = params.lines.filter((line) => {
    const id = resolveSlackNativeLineTaskId(line);
    return id !== undefined && params.frozenRows.has(id);
  });
  if (frozenLines.length === 0) {
    return [];
  }
  const thawed: string[] = [];
  for (const chunk of buildSlackProgressStreamChunks({
    lines: frozenLines,
    maxLineChars: params.maxLineChars,
    summaryRow: params.summaryRow,
  }) ?? []) {
    if (chunk.type !== "task_update") {
      continue;
    }
    const frozen = params.frozenRows.get(chunk.id);
    if (frozen !== undefined && frozen !== resolveSlackFrozenRowState(chunk)) {
      thawed.push(chunk.id);
    }
  }
  return thawed;
}

type SlackPlanRowsSource = {
  plan: readonly AgentPlanStep[] | undefined;
  maxLineChars: number;
  summaryRow: boolean;
};

export class SlackChainPlanSteps {
  onMessage: Set<string> | undefined;
  readonly shown: SlackShownPlanSteps = new Map();

  admits(id: string): boolean {
    return !this.onMessage || !isSlackPlanStepTaskId(id) || this.onMessage.has(id);
  }

  retire(tasks: SlackNativeStreamSnapshot["tasks"]): void {
    for (const [id, task] of tasks) {
      if (isSlackPlanStepTaskId(id)) {
        this.shown.set(
          id,
          resolveSlackPlanStepRendering({
            title: task.title,
            status: task.status,
            details: task.details?.source,
            output: task.output?.source,
          }),
        );
      }
    }
  }

  countOwed(source: SlackPlanRowsSource): number {
    const onMessage = this.onMessage;
    return onMessage
      ? buildSlackPlanRows(source).filter(
          (row) => !onMessage.has(row.id) && isSlackPlanStepUnshown(row, this.shown),
        ).length
      : 0;
  }

  admitUnshown(
    source: SlackPlanRowsSource & {
      ledger: SlackStreamMessageLedger;
      reserveText?: string;
      reserveFor?: readonly AnyChunk[];
    },
  ): void {
    const onMessage = this.onMessage;
    const candidates = onMessage
      ? buildSlackPlanRows(source).filter((row) => !onMessage.has(row.id))
      : [];
    if (!onMessage || candidates.length === 0) {
      return;
    }
    const plan = prioritizeSlackPlanRows(candidates, this.shown);
    if (plan.length === 0) {
      return;
    }
    const fit = planSlackStreamUpdateFit(source.ledger, {
      ...(source.reserveText ? { text: source.reserveText } : {}),
      chunks: [...(source.reserveFor ?? []), ...plan],
    });
    for (const row of plan) {
      if (fit.admittedTaskIds.has(row.id)) {
        onMessage.add(row.id);
      }
    }
  }
}

export function planSlackMessageRetirement(retire: {
  previous: SlackNativeStreamSnapshot;
  full: AnyChunk[] | undefined;
  finished: SlackNativeStreamSnapshot;
  chunksRejected: boolean;
}): {
  retiredTaskIds: string[];
  frozenRows: Map<string, string>;
  rolledThroughCard: number;
} {
  const onMessage = retire.chunksRejected ? retire.previous : retire.finished;
  const overflowing = (retire.full ?? []).some(
    (chunk) =>
      chunk.type === "task_update" &&
      !isSlackTurnScopedTaskId(chunk.id) &&
      !onMessage.tasks.has(chunk.id),
  );
  const carried = new Set<string>();
  const frozenRows = new Map<string, string>();
  const intended: AnyChunk[] = [];
  const intendedIds = new Set<string>();
  for (const chunk of retire.full ?? []) {
    if (chunk.type !== "task_update") {
      continue;
    }
    if (chunk.status === "in_progress" && resolveSlackReasoningTaskIndex(chunk.id) === undefined) {
      if (!overflowing) {
        carried.add(chunk.id);
      } else if (onMessage.tasks.has(chunk.id)) {
        frozenRows.set(chunk.id, resolveSlackFrozenRowState(chunk) ?? "");
      }
    }
    if (retire.chunksRejected && retire.previous.tasks.has(chunk.id)) {
      intended.push(chunk);
      intendedIds.add(chunk.id);
    }
  }
  if (retire.chunksRejected) {
    const changes = reconcileSlackNativeTaskChunks({ previous: retire.previous, chunks: intended });
    for (const chunk of changes.chunks ?? []) {
      if (chunk.type === "task_update" && intendedIds.has(chunk.id)) {
        carried.add(chunk.id);
      }
    }
  }
  const retiredTaskIds: string[] = [];
  let rolledThroughCard = 0;
  for (const id of onMessage.tasks.keys()) {
    if (isSlackTurnScopedTaskId(id) || carried.has(id)) {
      continue;
    }
    retiredTaskIds.push(id);
    const card = resolveSlackReasoningTaskIndex(id);
    if (card !== undefined) {
      rolledThroughCard = Math.max(rolledThroughCard, card);
    }
  }
  return { retiredTaskIds, frozenRows, rolledThroughCard };
}

export function planSlackMessageOpening(open: {
  chunks: AnyChunk[] | undefined;
  text?: string;
  reserveText?: string;
  reserveFor?: AnyChunk[];
  finalStatus?: SlackProgressFinalStatus;
  continuation: boolean;
  shownPlanSteps: SlackShownPlanSteps;
  taskLimit: number;
}): {
  update: { text?: string; chunks: AnyChunk[] };
  snapshot: SlackNativeStreamSnapshot;
  textSent: boolean;
  admittedTaskIds: ReadonlySet<string>;
  deferred: boolean;
  planStepIds: Set<string> | undefined;
} {
  const text = open.text ?? open.reserveText;
  const budgeted = open.continuation
    ? budgetSlackContinuationOpening({
        chunks: open.chunks ?? [],
        reserveFor: open.reserveFor ?? [],
        ...(text ? { text } : {}),
        shownPlanSteps: open.shownPlanSteps,
        taskLimit: open.taskLimit,
      })
    : undefined;
  const chunks = budgeted?.chunks ?? open.chunks;
  const fresh = new SlackStreamMessageLedger(open.taskLimit);
  fresh.recordText(text);
  const fit = planSlackStreamUpdateFit(fresh, { chunks });
  const opening = reconcileSlackNativeTaskChunks({
    previous: EMPTY_SLACK_NATIVE_STREAM_SNAPSHOT,
    finalStatus: open.finalStatus,
    chunks: chunks?.filter(
      (chunk) => chunk.type !== "task_update" || fit.admittedTaskIds.has(chunk.id),
    ),
  });
  const textSent = Boolean(open.text);
  const sent = opening.chunks?.length
    ? opening.chunks
    : textSent
      ? undefined
      : [{ type: "plan_update" as const, title: SLACK_REASONING_CONTINUED_TITLE }];
  return {
    update: {
      ...(textSent && open.text ? { text: open.text } : {}),
      chunks: sent ?? [],
    },
    snapshot: opening.chunks?.length
      ? opening.snapshot
      : { planTitle: SLACK_REASONING_CONTINUED_TITLE, tasks: new Map() },
    textSent,
    admittedTaskIds: fit.admittedTaskIds,
    deferred: budgeted ? budgeted.deferred : fit.deferredTaskIds.size > 0,
    planStepIds: budgeted?.planStepIds,
  };
}
