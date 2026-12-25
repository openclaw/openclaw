import type { AnyChunk } from "@slack/types";

const SLACK_STREAM_MESSAGE_BUDGET_UNITS = 10_500;
const SLACK_STREAM_MESSAGE_ROW_BUDGET_UNITS = 7_000;
const SLACK_STREAM_MESSAGE_TEXT_BUDGET_UNITS = 9_600;
export const SLACK_STREAM_MESSAGE_TASK_BUDGET = 50;
const SLACK_PLAN_BLOCK_UNITS = 58;
const SLACK_TASK_ROW_UNITS = 49;
const SLACK_RICH_FIELD_UNITS = 132;
const SLACK_TEXT_EMOJI_UNITS = 20;
const SLACK_RICH_TEXT_EMOJI_UNITS = 80;
const EMOJI_RE = /\p{Extended_Pictographic}/u;

const SLACK_STREAM_MESSAGE_MAX_AGE_MS = 8 * 60_000;

export type SlackStreamMessageUpdate = {
  text?: string;
  chunks?: readonly AnyChunk[];
};

export type SlackStreamMessageBudget = {
  units: number;
  rowUnits: number;
  textUnits: number;
  tasks: number;
};

const SLACK_STREAM_MESSAGE_BUDGET: SlackStreamMessageBudget = {
  units: SLACK_STREAM_MESSAGE_BUDGET_UNITS,
  rowUnits: SLACK_STREAM_MESSAGE_ROW_BUDGET_UNITS,
  textUnits: SLACK_STREAM_MESSAGE_TEXT_BUDGET_UNITS,
  tasks: SLACK_STREAM_MESSAGE_TASK_BUDGET,
};

function countSlackJsonStringUnits(text: string | undefined): number {
  const value = text ?? "";
  let units = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    units +=
      code >= 0x80 || code < 0x20 ? 6 : code === 0x22 || code === 0x5c || code === 0x2f ? 2 : 1;
  }
  return units;
}

function countSlackRichTextUnits(text: string | undefined): number {
  let units = 0;
  for (const char of text ?? "") {
    units += EMOJI_RE.test(char) ? SLACK_RICH_TEXT_EMOJI_UNITS : countSlackJsonStringUnits(char);
  }
  return units;
}

function countSlackTextUnits(text: string | undefined): number {
  let units = 0;
  for (const char of text ?? "") {
    units += EMOJI_RE.test(char) ? SLACK_TEXT_EMOJI_UNITS : 1;
  }
  return units;
}

type LedgerRow = { task: number; details: number; output: number };

function appendRichField(current: number, text: string | undefined): number {
  const units = countSlackRichTextUnits(text);
  return units === 0 ? current : current + (current === 0 ? SLACK_RICH_FIELD_UNITS : 0) + units;
}

export class SlackStreamMessageLedger {
  readonly taskLimit: number;
  private readonly rows = new Map<string, LedgerRow>();
  private readonly openRows = new Map<string, string>();
  private planTitle: number | undefined;
  private text = 0;
  private readonly startedAt = Date.now();

  constructor(taskLimit: number = SLACK_STREAM_MESSAGE_TASK_BUDGET) {
    this.taskLimit = Math.max(1, Math.min(Math.floor(taskLimit), SLACK_STREAM_MESSAGE_TASK_BUDGET));
  }

  get expiring(): boolean {
    return Date.now() - this.startedAt >= SLACK_STREAM_MESSAGE_MAX_AGE_MS;
  }

  get size(): number {
    return this.rowSize + this.text;
  }

  get rowSize(): number {
    if (this.planTitle === undefined && this.rows.size === 0) {
      return 0;
    }
    let total = SLACK_PLAN_BLOCK_UNITS + (this.planTitle ?? 0);
    for (const row of this.rows.values()) {
      total += row.task + row.details + row.output;
    }
    return total;
  }

  get textSize(): number {
    return this.text;
  }

  get taskCount(): number {
    return this.rows.size;
  }

  get isEmpty(): boolean {
    return this.rows.size === 0 && this.planTitle === undefined && this.text === 0;
  }

  hasTask(id: string): boolean {
    return this.rows.has(id);
  }

  fresh(): SlackStreamMessageLedger {
    return new SlackStreamMessageLedger(this.taskLimit);
  }

  clone(): SlackStreamMessageLedger {
    const copy = new SlackStreamMessageLedger(this.taskLimit);
    for (const [id, row] of this.rows) {
      copy.rows.set(id, { ...row });
    }
    for (const [id, title] of this.openRows) {
      copy.openRows.set(id, title);
    }
    copy.planTitle = this.planTitle;
    copy.text = this.text;
    return copy;
  }

  recordText(text: string | undefined): void {
    this.text += countSlackTextUnits(text);
  }

  recordChunk(chunk: AnyChunk): void {
    if (chunk.type === "plan_update") {
      this.planTitle = countSlackJsonStringUnits(chunk.title);
      return;
    }
    if (chunk.type === "markdown_text") {
      this.text += countSlackTextUnits(chunk.text);
      return;
    }
    if (chunk.type !== "task_update") {
      return;
    }
    const row = this.rows.get(chunk.id) ?? { task: 0, details: 0, output: 0 };
    row.task =
      SLACK_TASK_ROW_UNITS +
      countSlackJsonStringUnits(chunk.id) +
      countSlackJsonStringUnits(chunk.title);
    row.details = appendRichField(row.details, chunk.details);
    row.output = appendRichField(row.output, chunk.output);
    this.rows.set(chunk.id, row);
    if (chunk.status === "complete" || chunk.status === "error") {
      this.openRows.delete(chunk.id);
    } else if (chunk.status === "pending" || chunk.status === "in_progress") {
      this.openRows.set(chunk.id, chunk.title);
    }
  }

  openTaskCloseChunks(): AnyChunk[] {
    return Array.from(this.openRows, ([id, title]) => ({
      type: "task_update",
      id,
      title,
      status: "complete",
    }));
  }

  record(update: SlackStreamMessageUpdate): void {
    this.recordText(update.text);
    for (const chunk of update.chunks ?? []) {
      this.recordChunk(chunk);
    }
  }
}

export type SlackStreamUpdateFit = {
  fits: boolean;
  textFits: boolean;
  admittedTaskIds: Set<string>;
  deferredTaskIds: Set<string>;
};

export function planSlackStreamUpdateFit(
  ledger: SlackStreamMessageLedger,
  update: SlackStreamMessageUpdate,
  budget: SlackStreamMessageBudget = SLACK_STREAM_MESSAGE_BUDGET,
): SlackStreamUpdateFit {
  const empty = ledger.isEmpty;
  const base = ledger.clone();
  const incoming: AnyChunk[] = [];
  for (const chunk of update.chunks ?? []) {
    if (chunk.type === "task_update" && !ledger.hasTask(chunk.id)) {
      incoming.push(chunk);
    } else {
      base.recordChunk(chunk);
    }
  }
  const textUnits = countSlackTextUnits(update.text);
  const textFits =
    textUnits === 0 ||
    empty ||
    (base.size + textUnits <= budget.units && base.textSize + textUnits <= budget.textUnits);
  if (textFits) {
    base.recordText(update.text);
  }
  const admittedTaskIds = new Set<string>();
  const deferredTaskIds = new Set<string>();
  for (const chunk of incoming) {
    if (chunk.type !== "task_update") {
      continue;
    }
    if (deferredTaskIds.size > 0) {
      deferredTaskIds.add(chunk.id);
      continue;
    }
    const next = base.clone();
    next.recordChunk(chunk);
    const fits =
      next.taskCount <= Math.min(budget.tasks, ledger.taskLimit) &&
      next.rowSize <= budget.rowUnits &&
      next.size <= budget.units;
    if (fits || (empty && base.taskCount === 0)) {
      admittedTaskIds.add(chunk.id);
      base.recordChunk(chunk);
      continue;
    }
    deferredTaskIds.add(chunk.id);
  }
  return {
    fits: textFits && deferredTaskIds.size === 0,
    textFits,
    admittedTaskIds,
    deferredTaskIds,
  };
}
