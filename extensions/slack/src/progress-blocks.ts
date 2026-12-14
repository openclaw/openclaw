import { hash } from "node:crypto";
import type { AnyChunk, TaskUpdateChunk } from "@slack/types";
import type { Block, KnownBlock } from "@slack/web-api";
import {
  type AgentPlanStep,
  type ChannelProgressDraftCompositorSnapshot,
  type ChannelProgressDraftLine,
  compactChannelProgressDraftLine,
  selectPlanChecklistSteps,
} from "openclaw/plugin-sdk/channel-outbound";
import { SLACK_MAX_BLOCKS } from "./blocks-input.js";
import { normalizeSlackOutboundText } from "./format.js";
import { escapeSlackMrkdwn } from "./monitor/mrkdwn.js";
import { isSlackReasoningCardLine } from "./progress-reasoning.js";
import { SLACK_SESSION_LINK_ACTION_ID } from "./reply-action-ids.js";
import { applyAppendOnlyStreamUpdate } from "./stream-mode.js";
import { truncateSlackText } from "./truncate.js";

const SLACK_PROGRESS_FIELD_MAX = 1800;
const DEFAULT_SLACK_PROGRESS_DETAIL_MAX_CHARS = 120;
const DEFAULT_SLACK_PROGRESS_TASK_DETAIL_MAX_CHARS = 48;
const SLACK_PROGRESS_CHUNK_TEXT_MAX = 256;
const SLACK_PROGRESS_TASK_TITLE_MAX = 120;
// Reasoning cards carry the text in the title. The cap is ours, chosen below the
// 256 characters Slack documents per task_update field.
const SLACK_PROGRESS_REASONING_TITLE_MAX = 250;
const SLACK_PROGRESS_PLAN_FALLBACK_TITLE = "Thinking";
const SLACK_PROGRESS_LINE_DELTA_RE = /(?:^|\s)\+(\d+)\s+[−-](\d+)(?=\s|$)/u;
// Work IDs cannot contain hyphens; this namespace marks transient attention.
const SLACK_ATTENTION_TASK_PREFIX = "openclaw-attention-";
/** The quiet card's one work-summary row. */
export const SLACK_SUMMARY_TASK_ID = "openclaw_summary";

type SlackPlanTaskStatus = TaskUpdateChunk["status"];
type SlackPlanTask = Pick<TaskUpdateChunk, "id" | "title" | "status" | "details" | "output">;
type SlackProgressDiffStat = NonNullable<ChannelProgressDraftCompositorSnapshot["diffStat"]>;

export type SlackProgressSessionLink = { url: string; text: string };

function field(text: string) {
  return { type: "mrkdwn" as const, text: truncateSlackText(text, SLACK_PROGRESS_FIELD_MAX) };
}

type SlackProgressText = { text: string; format?: "plain" };

function progressTextSection(value: SlackProgressText, style?: "italic"): Block | KnownBlock {
  if (value.format === "plain") {
    return {
      type: "section",
      text: {
        type: "plain_text",
        text: truncateSlackText(value.text, SLACK_PROGRESS_FIELD_MAX),
        emoji: false,
      },
    };
  }
  const rendered = renderProgressCardText(value.text, style);
  const marker = style === "italic" ? "_" : "";
  return { type: "section", text: field(`${marker}${rendered}${marker}`) };
}

export function buildSlackProgressTextBlocks(
  blocks: NonNullable<ChannelProgressDraftCompositorSnapshot["preparedBlocks"]>,
): (Block | KnownBlock)[] {
  return blocks.map((block) =>
    progressTextSection({
      text: block.text,
      format: block.format === "plain" ? "plain" : undefined,
    }),
  );
}

function resolveMaxLineChars(value: number | undefined, fallback: number): number {
  return value && value > 0 ? Math.floor(value) : fallback;
}

function compactDetail(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) {
    return normalized;
  }
  if (maxChars <= 1) {
    return "…";
  }
  const keepStart = Math.max(1, Math.ceil((maxChars - 1) * 0.45));
  const keepEnd = Math.max(1, maxChars - keepStart - 1);
  return `${chars.slice(0, keepStart).join("").trimEnd()}…${chars
    .slice(-keepEnd)
    .join("")
    .trimStart()}`;
}

function compactTitle(value: string, maxChars = SLACK_PROGRESS_TASK_TITLE_MAX): string {
  return truncateSlackText(value.replace(/\s+/g, " ").trim(), maxChars);
}

// Card text is transient status: render authored Markdown as mrkdwn, but never
// let it ping anyone or nest the card's own italic wrapper.
function renderProgressCardText(text: string, enclosingStyle?: "italic"): string {
  return normalizeSlackOutboundText(text, { mentions: "escape", enclosingStyle });
}

function lineDetailParts(line: ChannelProgressDraftLine): string[] {
  return [
    line.detail,
    line.status && line.status !== "completed" && !line.detail?.includes(line.status)
      ? line.status
      : undefined,
  ]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part));
}

function isSlackCommentaryLine(line: Pick<ChannelProgressDraftLine, "id">): boolean {
  return line.id?.startsWith("commentary:") === true;
}

function lineTaskTitle(line: ChannelProgressDraftLine): string {
  // Authored text is the row itself: reasoning cards and quiet-card commentary.
  if (isSlackReasoningCardLine(line) || isSlackCommentaryLine(line)) {
    return compactTitle(line.text, SLACK_PROGRESS_REASONING_TITLE_MAX);
  }
  const label = line.label.replace(/\s+/g, " ").trim() || line.toolName || line.kind || "Update";
  const fallback = line.text.replace(/\s+/g, " ").trim();
  if (fallback && fallback !== label) {
    return compactTitle(lineDetailParts(line).length > 0 || line.status ? label : fallback);
  }
  return compactTitle(label);
}

function lineTaskOutput(line: ChannelProgressDraftLine): string | undefined {
  const match = line.detail ? SLACK_PROGRESS_LINE_DELTA_RE.exec(line.detail) : null;
  if (match) {
    return `+${match[1]} −${match[2]}`;
  }
  const status = line.status?.replace(/\s+/g, " ").trim();
  return status && lineTaskStatus(line) === "error" ? status : undefined;
}

function lineTaskStatus(line: ChannelProgressDraftLine): SlackPlanTaskStatus {
  const normalized = line.status?.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normalized) {
    return "in_progress";
  }
  if (
    normalized === "complete" ||
    normalized === "completed" ||
    normalized === "done" ||
    normalized === "ok" ||
    normalized === "success" ||
    normalized === "succeeded" ||
    normalized === "successful" ||
    normalized === "exit 0"
  ) {
    return "complete";
  }
  if (
    normalized === "error" ||
    normalized === "failed" ||
    normalized === "failure" ||
    normalized.startsWith("exit ")
  ) {
    return "error";
  }
  return "in_progress";
}

function stableTaskIdPart(value: string, slugValue = value): string {
  const slug = slugValue
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const suffix = hash("sha256", value, "hex").slice(0, 8);
  return `${(slug || "task").slice(0, 48)}_${suffix}`;
}

/** Native task id of a line that carries its own id; content-keyed lines have none until rendered. */
export function resolveSlackNativeLineTaskId(
  line: Pick<ChannelProgressDraftLine, "id">,
): string | undefined {
  return line.id?.trim() ? stableTaskIdPart(line.id) : undefined;
}

/** 1-based card number behind a native task id minted for a `reasoning:<n>` line. */
export function resolveSlackReasoningTaskIndex(id: string): number | undefined {
  const match = /^reasoning_(\d+)_[0-9a-f]{8}$/u.exec(id);
  return match ? Number(match[1]) : undefined;
}

function resolveLineTaskIdentity(
  line: ChannelProgressDraftLine,
  contentIdOccurrences: Map<string, number>,
): string {
  const ownId = resolveSlackNativeLineTaskId(line);
  if (ownId) {
    return ownId;
  }
  const contentKey = [line.kind, line.toolName, line.label, line.text].join("\0");
  const id = stableTaskIdPart(contentKey, line.toolName ?? line.kind ?? line.label);
  // Suffix singletons too, so duplicates entering the window cannot re-key them.
  const occurrence = (contentIdOccurrences.get(id) ?? 0) + 1;
  contentIdOccurrences.set(id, occurrence);
  return `${id}_${occurrence}`;
}

/**
 * How a finished turn closes its card. `stopped` (a user stop) closes open
 * rows like `complete`, since Slack has no stopped row state, but never marks
 * failed rows recovered and titles the card "Stopped".
 */
const finalStates = {
  complete: { title: "Completed", status: "complete" },
  error: { title: "Failed", status: "error" },
  stopped: { title: "Stopped", status: "complete" },
  waiting: { title: "Waiting for results", status: "pending" },
  silent: { title: "No final reply", status: "complete" },
} as const;
export type SlackProgressFinalStatus = keyof typeof finalStates;

export function isSlackUnansweredTitle(title: string): boolean {
  return title === finalStates.waiting.title || title === finalStates.silent.title;
}

function formatProgressAttentionTitle(
  line: ChannelProgressDraftLine,
  finalStatus: SlackProgressFinalStatus | undefined,
): string | undefined {
  if (line.kind === "approval") {
    return line.status === "requested" && finalStatus === undefined
      ? compactTitle(`Approval required: ${line.detail || line.label}`)
      : undefined;
  }
  if (lineTaskStatus(line) !== "error") {
    return undefined;
  }
  const title = [...new Set([line.label, line.detail, line.status].filter(Boolean))].join(" — ");
  return compactTitle(finalStatus === "complete" ? `Recovered: ${title}` : title);
}

/** What the quiet card is doing now and since when: a running tool's line, else thinking. */
export type SlackSummaryActivity = { line?: ChannelProgressDraftLine; elapsedMs: number };

// Elapsed shows once an activity runs this long, in steps the liveness tick
// crosses, so a tick only sends when the visible text changes.
const SLACK_ACTIVITY_ELAPSED_MIN_MS = 30_000;
const SLACK_ACTIVITY_ELAPSED_STEP_SECONDS = 15;

function formatSlackActivityElapsed(elapsedMs: number): string {
  const seconds =
    Math.floor(elapsedMs / 1000 / SLACK_ACTIVITY_ELAPSED_STEP_SECONDS) *
    SLACK_ACTIVITY_ELAPSED_STEP_SECONDS;
  const minutes = Math.floor(seconds / 60);
  if (minutes === 0) {
    return `${seconds}s`;
  }
  if (minutes < 60) {
    return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
  }
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** A row title plus the activity's elapsed time, once it runs long. */
function withSlackActivityElapsed(title: string, elapsedMs: number, maxChars: number): string {
  if (elapsedMs < SLACK_ACTIVITY_ELAPSED_MIN_MS) {
    return compactTitle(title, maxChars);
  }
  const suffix = ` · ${formatSlackActivityElapsed(elapsedMs)}`;
  return `${compactTitle(title, maxChars - suffix.length)}${suffix}`;
}

/** Summary row title: the current activity, plus its own elapsed time once it runs long. */
function formatSlackSummaryActivity(activity: SlackSummaryActivity, maxLineChars: number): string {
  const { line } = activity;
  const detail = line?.detail ? compactDetail(line.detail, maxLineChars) : undefined;
  const label = line
    ? detail
      ? `${lineTaskTitle(line)} — ${detail}`
      : lineTaskTitle(line)
    : SLACK_PROGRESS_PLAN_FALLBACK_TITLE;
  return withSlackActivityElapsed(label, activity.elapsedMs, SLACK_PROGRESS_TASK_TITLE_MAX);
}

export function buildSlackProgressStreamChunks(params: {
  title?: string;
  lines: readonly ChannelProgressDraftLine[];
  plan?: readonly AgentPlanStep[];
  maxLineChars?: number;
  /** Quiet cards keep one stable work row instead of a task per tool call. */
  summaryRow?: boolean;
  /** Running quiet card: the summary row shows this instead of the headline. */
  summaryActivity?: SlackSummaryActivity;
  /**
   * Own task id of the commentary row that takes over the quiet card's
   * summary row the message already shows: Slack cannot remove a row.
   */
  summaryAliasTaskId?: string;
  /** Terminal status applied to rows still in progress when the turn finishes. */
  finalInProgressStatus?: SlackProgressFinalStatus;
  diffStat?: SlackProgressDiffStat;
  sessionLinks?: readonly SlackProgressSessionLink[];
  /** Plan title when neither a headline nor a work row supplies one. */
  fallbackTitle?: string;
}): AnyChunk[] | undefined {
  const approvals = params.lines.filter((line) => line.kind === "approval");
  // The quiet card shows no tool rows. Reasoning it was asked to show and the
  // model's commentary render as rows; with neither, one summary row.
  const taskLines = params.lines.filter(
    (line) =>
      line.kind !== "approval" &&
      (!params.summaryRow || isSlackReasoningCardLine(line) || isSlackCommentaryLine(line)),
  );
  // Native tasks follow the full plan or compositor window. Block Kit's block
  // limit does not apply here: truncation hides late failures and shifts plan IDs.
  // Slack cannot remove native rows. Position-keyed plan IDs let snapshots
  // replace row i; reconciliation completes rows that disappear.
  const tasks: SlackPlanTask[] = (params.plan ?? []).map((entry, index) => ({
    id: `plan_step_${index + 1}`,
    title: compactTitle(entry.step),
    status: entry.status === "completed" ? "complete" : entry.status,
  }));
  const maxLineChars = resolveMaxLineChars(
    params.maxLineChars,
    DEFAULT_SLACK_PROGRESS_TASK_DETAIL_MAX_CHARS,
  );
  const taskContentIdOccurrences = new Map<string, number>();
  // Reasoning cards and commentary never lend their text to the plan headline.
  const reasoningTaskIds = new Set<string>();
  const commentaryTaskIds: string[] = [];
  for (const line of taskLines) {
    const id = resolveLineTaskIdentity(line, taskContentIdOccurrences);
    const task: SlackPlanTask = { id, title: lineTaskTitle(line), status: lineTaskStatus(line) };
    if (isSlackReasoningCardLine(line)) {
      reasoningTaskIds.add(id);
    }
    if (isSlackCommentaryLine(line)) {
      commentaryTaskIds.push(id);
      // A long note keeps its whole text in the row's details.
      if (task.title !== line.text) {
        task.details = line.text;
      }
    }
    // Native tasks append details/output; keep details stable and put results in
    // output so a status change cannot repeat the command.
    const detail = line.detail
      ?.replace(SLACK_PROGRESS_LINE_DELTA_RE, "")
      .replace(/\s+·\s*$/u, "")
      .trim();
    const details =
      detail && detail !== line.status?.trim() ? compactDetail(detail, maxLineChars) : undefined;
    const output = lineTaskOutput(line);
    if (details) {
      task.details = details;
    }
    if (output) {
      task.output = output;
    }
    tasks.push(task);
  }
  const contentIdOccurrences = new Map<string, number>();
  const attention: SlackPlanTask[] = [];
  for (const line of approvals) {
    const title = formatProgressAttentionTitle(line, params.finalInProgressStatus);
    if (title !== undefined) {
      attention.push({
        id: `${SLACK_ATTENTION_TASK_PREFIX}${resolveLineTaskIdentity(line, contentIdOccurrences)}`,
        title,
        status: "pending",
      });
    }
  }
  const status = params.finalInProgressStatus;
  const final = status && finalStates[status];
  const summaryTitle = final?.title ?? (params.summaryRow ? "Working" : "Completed");
  const closedTaskStatus = final?.status;
  const headline =
    status === "waiting" || status === "silent" ? summaryTitle : params.title?.trim();
  // A finished quiet card says how the turn ended, whatever row came last.
  const newest =
    params.summaryRow && params.finalInProgressStatus
      ? undefined
      : tasks.findLast(
          (task) => !reasoningTaskIds.has(task.id) && !commentaryTaskIds.includes(task.id),
        );
  const title = compactTitle(
    headline ||
      (newest?.details ? `${newest.title} — ${newest.details}` : newest?.title) ||
      (params.summaryRow ? summaryTitle : attention.at(-1)?.title) ||
      params.fallbackTitle ||
      SLACK_PROGRESS_PLAN_FALLBACK_TITLE,
    SLACK_PROGRESS_CHUNK_TEXT_MAX,
  );
  // The newest commentary row is the current step: it shows how long the
  // current activity has run, refreshed by the liveness tick.
  const currentCommentary = tasks.find((task) => task.id === commentaryTaskIds.at(-1));
  if (currentCommentary?.status === "in_progress" && params.summaryActivity) {
    currentCommentary.title = withSlackActivityElapsed(
      currentCommentary.title,
      params.summaryActivity.elapsedMs,
      SLACK_PROGRESS_REASONING_TITLE_MAX,
    );
  }
  const summaryAlias = tasks.find((task) => task.id === params.summaryAliasTaskId);
  if (summaryAlias && params.summaryRow) {
    summaryAlias.id = SLACK_SUMMARY_TASK_ID;
  }
  const diffOutput =
    params.diffStat && (params.diffStat.added > 0 || params.diffStat.removed > 0)
      ? `+${params.diffStat.added} −${params.diffStat.removed}`
      : undefined;
  const hasWorkRows = params.summaryRow
    ? tasks.some((task) => !reasoningTaskIds.has(task.id))
    : tasks.length > 0;
  if (!hasWorkRows && (params.summaryRow || params.sessionLinks?.length || diffOutput)) {
    // Native rows cannot be removed, so the quiet card owns one replaceable
    // summary row for the whole turn, above its reasoning rows; detailed cards
    // add it only as a receipt.
    tasks.unshift({
      id: SLACK_SUMMARY_TASK_ID,
      title: params.summaryRow
        ? params.summaryActivity && !params.finalInProgressStatus
          ? formatSlackSummaryActivity(params.summaryActivity, maxLineChars)
          : compactTitle(title)
        : summaryTitle,
      status: closedTaskStatus ?? (params.summaryRow ? "in_progress" : "complete"),
    });
  }
  tasks.push(...attention);
  if (
    params.finalInProgressStatus === "error" &&
    !tasks.some((task) => task.status === "in_progress" || task.status === "error")
  ) {
    tasks.push({ id: "openclaw_attention", title: "Failed", status: "error" });
  }
  if (!headline && tasks.length === 0) {
    return undefined;
  }
  const finalTaskIndex = tasks.length - 1;
  const taskChunks: TaskUpdateChunk[] = tasks.map((task, index) => {
    const recovered = params.finalInProgressStatus === "complete" && task.status === "error";
    const chunk: TaskUpdateChunk = Object.assign({ type: "task_update" as const }, task);
    chunk.title = recovered ? compactTitle(`Recovered: ${task.title}`) : task.title;
    chunk.status = recovered
      ? "complete"
      : task.status === "in_progress"
        ? (closedTaskStatus ?? task.status)
        : task.status;
    if (index === finalTaskIndex && diffOutput) {
      chunk.output = [task.output, diffOutput].filter(Boolean).join(" · ");
    }
    if (index === finalTaskIndex && params.sessionLinks?.length) {
      // The live Slack API requires url_source; @slack/types 3.0.0 still declares the old `url` tag.
      chunk.sources = params.sessionLinks.map((link) => ({
        type: "url_source",
        ...link,
      })) as unknown as NonNullable<TaskUpdateChunk["sources"]>;
    }
    return chunk;
  });
  return [{ type: "plan_update", title }, ...taskChunks];
}

type SlackProgressCardState = "working" | "success" | "error";

function joinRecentProgressRows(rows: readonly string[]): string {
  const rendered: string[] = [];
  let length = 0;
  for (const row of rows.toReversed()) {
    const nextLength = length + row.length + (rendered.length > 0 ? 1 : 0);
    if (nextLength > SLACK_PROGRESS_FIELD_MAX) {
      break;
    }
    rendered.push(row);
    length = nextLength;
  }
  return rendered.toReversed().join("\n");
}

export function buildSlackProgressCardBlocks(params: {
  state: SlackProgressCardState;
  detailed: boolean;
  title?: string;
  lines: readonly ChannelProgressDraftLine[];
  plan?: readonly AgentPlanStep[];
  narration?: readonly SlackProgressText[];
  maxLineChars?: number;
  toolCalls?: number;
  elapsedSeconds?: number;
  diffStat?: SlackProgressDiffStat;
  sessionLinks?: readonly SlackProgressSessionLink[];
}): (Block | KnownBlock)[] {
  const maxLineChars = resolveMaxLineChars(
    params.maxLineChars,
    DEFAULT_SLACK_PROGRESS_DETAIL_MAX_CHARS,
  );
  const selected = selectPlanChecklistSteps(params.detailed ? (params.plan ?? []) : [], {
    maxLines: SLACK_MAX_BLOCKS,
  });
  const planLines = [
    ...(selected.summary ? [selected.summary] : []),
    ...selected.steps.map(
      ({ step, status }) =>
        `${status === "completed" ? "✓" : status === "in_progress" ? "▸" : "▢"} ${step}`,
    ),
  ].map((line) => compactChannelProgressDraftLine(line, maxLineChars));
  const narration = new Map<string, SlackProgressText["format"]>();
  for (const part of params.narration ?? []) {
    const text = part.text.replace(/\s+/g, " ").trim();
    if (text) {
      narration.set(text, part.format ?? narration.get(text));
    }
  }
  const lines = params.lines.filter((line) =>
    line.kind === "item" && !line.toolName
      ? !narration.has(
          line.text
            .replace(/^_(.*)_$/gmu, "$1")
            .replace(/\s+/g, " ")
            .trim(),
        )
      : params.detailed || line.kind === "approval",
  );
  const { diffStat: diff, toolCalls, elapsedSeconds } = params;
  const diffStat =
    diff && (diff.files || diff.added || diff.removed)
      ? [
          `${diff.files} ${diff.files === 1 ? "file" : "files"}`,
          ...(diff.added > 0 ? [`+${diff.added}`] : []),
          ...(diff.removed > 0 ? [`−${diff.removed}`] : []),
        ].join(" ")
      : undefined;
  const workingFooter = [
    ...(toolCalls && toolCalls > 0 ? [`${toolCalls} ${toolCalls === 1 ? "tool" : "tools"}`] : []),
    ...(diffStat ? [diffStat] : []),
    ...(elapsedSeconds && elapsedSeconds > 0 ? [`${elapsedSeconds}s`] : []),
  ].join(" · ");
  // A finished card keeps only the durable diff stat. Tool-call/elapsed counters
  // are live working state, not a receipt to leave behind in the transcript.
  const footer = params.state === "working" ? workingFooter : diffStat;
  const finalStatus =
    params.state === "working" ? undefined : params.state === "success" ? "complete" : "error";
  const attention = lines.flatMap((line) => {
    const title = formatProgressAttentionTitle(line, finalStatus);
    return title === undefined ? [] : [escapeSlackMrkdwn(title)];
  });
  const sections = [
    planLines.map((line) => renderProgressCardText(line)).join("\n"),
    joinRecentProgressRows(
      lines
        .filter((line) => line.kind !== "approval" && lineTaskStatus(line) !== "error")
        .slice(-SLACK_MAX_BLOCKS)
        .map((line) => {
          if (line.kind === "item" && !line.toolName) {
            // Commentary arrives already wrapped in the lane's italics.
            const text = line.text.replace(/^_(.*)_$/su, "$1");
            return `_${renderProgressCardText(compactDetail(text, maxLineChars), "italic")}_`;
          }
          const detail = compactDetail(lineDetailParts(line).join(" · "), maxLineChars);
          return escapeSlackMrkdwn(detail ? `${line.label} — ${detail}` : line.label);
        }),
    ),
    // Attention has its own bounded section so activity truncation cannot hide it.
    joinRecentProgressRows(attention),
  ];
  const title = params.title?.trim();
  const blocks: (Block | KnownBlock)[] = [
    // A failed turn may end without any error reply; the card is its only visible outcome.
    ...(params.state === "error" ? [progressTextSection({ text: "Failed", format: "plain" })] : []),
    ...(title ? [progressTextSection({ text: title, format: "plain" })] : []),
    ...[...narration].map(([text, format]) => progressTextSection({ text, format }, "italic")),
    ...sections.filter(Boolean).map((text) => ({ type: "section" as const, text: field(text) })),
  ];
  if (params.detailed && footer) {
    blocks.push({ type: "context", elements: [field(footer)] });
  }
  if (params.state !== "working" && params.sessionLinks?.length) {
    blocks.push({
      type: "actions",
      elements: params.sessionLinks.map((link, index) => ({
        type: "button" as const,
        action_id:
          index === 0 ? SLACK_SESSION_LINK_ACTION_ID : `${SLACK_SESSION_LINK_ACTION_ID}:${index}`,
        text: { type: "plain_text" as const, text: link.text },
        url: link.url,
      })),
    });
  }
  return blocks.slice(0, SLACK_MAX_BLOCKS);
}

type SlackNativeStreamField = { rendered: string; source: string };

type SlackNativeTaskRow = Pick<TaskUpdateChunk, "title" | "status"> & {
  details?: SlackNativeStreamField;
  output?: SlackNativeStreamField;
  sourcesSent?: boolean;
};

/** Task rows and plan title already delivered to one native Slack stream. */
export type SlackNativeStreamSnapshot = {
  planTitle?: string;
  tasks: ReadonlyMap<string, SlackNativeTaskRow>;
};

export const EMPTY_SLACK_NATIVE_STREAM_SNAPSHOT: SlackNativeStreamSnapshot = { tasks: new Map() };

const SLACK_TASK_FIELD_SEPARATOR = " · ";

// Slack appends `details`/`output` text per task_update for the same id
// (verified live 2026-08-17: two chunks with "detA"/"detB" rendered "detAdetB");
// title/status replace. Each field therefore streams as append-only text: send
// only the unsent suffix, and join a divergent value with a separator.
function resolveTaskFieldDelta(
  previous: SlackNativeStreamField | undefined,
  incoming: string | undefined,
): { field: SlackNativeStreamField | undefined; delta: string | undefined } {
  if (!incoming) {
    return { field: previous, delta: undefined };
  }
  // A restatement already visible in the row (write start "to a.ts (22 chars)"
  // -> patch result "a.ts") adds nothing; joining it would only repeat the file.
  if (previous?.rendered.includes(incoming)) {
    return { field: { rendered: previous.rendered, source: incoming }, delta: undefined };
  }
  const next = applyAppendOnlyStreamUpdate({
    incoming,
    rendered: previous?.rendered ?? "",
    source: previous?.source ?? "",
    separator: SLACK_TASK_FIELD_SEPARATOR,
  });
  const delta = next.changed ? next.rendered.slice(previous?.rendered.length ?? 0) : undefined;
  return { field: { rendered: next.rendered, source: next.source }, delta };
}

/**
 * Turns a full task snapshot into the delta Slack must receive. Native streams
 * key rows by persistent id with no removal chunk: unchanged rows are omitted,
 * changed rows carry only their unsent field text, and rows that dropped out
 * (plan shrinks, tool-line <-> plan source switches) get a final complete
 * update or they linger in_progress forever.
 */
export function reconcileSlackNativeTaskChunks(params: {
  previous: SlackNativeStreamSnapshot;
  chunks: AnyChunk[] | undefined;
  finalStatus?: SlackProgressFinalStatus;
}): { chunks: AnyChunk[] | undefined; snapshot: SlackNativeStreamSnapshot } {
  const nextTasks = new Map<string, SlackNativeTaskRow>();
  let planTitle = params.previous.planTitle;
  const emitted: AnyChunk[] = [];
  // Empty authoritative snapshots retract the headline as well as their task rows.
  if (!params.chunks?.length && planTitle && planTitle !== SLACK_PROGRESS_PLAN_FALLBACK_TITLE) {
    planTitle = SLACK_PROGRESS_PLAN_FALLBACK_TITLE;
    emitted.push({ type: "plan_update", title: planTitle });
  }
  for (const chunk of params.chunks ?? []) {
    if (chunk.type === "plan_update") {
      if (chunk.title !== planTitle) {
        planTitle = chunk.title;
        emitted.push(chunk);
      }
      continue;
    }
    if (chunk.type !== "task_update") {
      emitted.push(chunk);
      continue;
    }
    const previousRow = params.previous.tasks.get(chunk.id);
    const row: SlackNativeTaskRow = { title: chunk.title, status: chunk.status };
    const update: TaskUpdateChunk = {
      type: "task_update",
      id: chunk.id,
      title: chunk.title,
      status: chunk.status,
    };
    let fieldsChanged = false;
    for (const key of ["details", "output"] as const) {
      const { field: nextField, delta } = resolveTaskFieldDelta(previousRow?.[key], chunk[key]);
      if (nextField) {
        row[key] = nextField;
      }
      if (delta) {
        update[key] = delta;
        fieldsChanged = true;
      }
    }
    // The session source is a per-turn constant; deliver it once.
    const sourcesChanged = Boolean(chunk.sources) && !previousRow?.sourcesSent;
    if (sourcesChanged || previousRow?.sourcesSent) {
      row.sourcesSent = true;
    }
    nextTasks.set(chunk.id, row);
    const rowChanged =
      !previousRow ||
      previousRow.title !== chunk.title ||
      previousRow.status !== chunk.status ||
      fieldsChanged ||
      sourcesChanged;
    if (!rowChanged) {
      continue;
    }
    if (sourcesChanged) {
      update.sources = chunk.sources;
    }
    emitted.push(update);
  }
  for (const [id, row] of params.previous.tasks) {
    if (nextTasks.has(id)) {
      continue;
    }
    // Failed tool history outlives the rolling window until successful closeout.
    // Never resend append-only fields.
    const recovered = row.status === "error" && params.finalStatus === "complete";
    if (row.status === "complete" || (row.status === "error" && !recovered)) {
      nextTasks.set(id, row);
      continue;
    }
    const title = recovered ? compactTitle(`Recovered: ${row.title}`) : row.title;
    nextTasks.set(id, { ...row, title, status: "complete" });
    emitted.push({ type: "task_update", id, title, status: "complete" });
  }
  return {
    chunks: emitted.length > 0 ? emitted : undefined,
    snapshot: { ...(planTitle ? { planTitle } : {}), tasks: nextTasks },
  };
}
