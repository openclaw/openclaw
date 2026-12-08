import { expectDefined } from "@openclaw/normalization-core";
import { asPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { asNullableRecord as asObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { normalizeTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  isCommandBearingToolCall,
  isShellToolDisplayName,
  resolveToolDisplay,
} from "../agents/tool-display.js";
import { formatToolAggregate, formatToolAggregateParts } from "../auto-reply/tool-meta.js";
import type {
  BlockStreamingChunkConfig,
  BlockStreamingCoalesceConfig,
  ChannelStreamingCommandTextMode,
  ChannelStreamingProgressConfig,
  StreamingMode,
} from "../config/types.base.js";
import { isAgentPlanProgressToolName } from "../session-cards/progress-card-input.js";
import { fnv1aUtf16 } from "../shared/fnv1a.js";
import { compactProgressText } from "../shared/text-truncate.js";
import { escapeMarkdownText } from "../shared/text/escape-markdown.js";
import { asBoolean } from "../utils/boolean.js";
import {
  formatChannelProgressDraftDiffStat,
  type ChannelProgressDraftDiffStat,
} from "./progress-draft-diffstat.js";
import {
  getProgressDraftLineText,
  isChannelProgressAttentionLine,
  isChannelProgressPriorityLine,
  type ChannelProgressDraftLine,
} from "./progress-draft-lines.js";
import { PROGRESS_TOOL_GLYPHS } from "./progress-tool-glyphs.js";
import {
  getChannelStreamingConfigObject,
  type StreamingCompatEntry,
} from "./streaming-config-readers.js";

export {
  isChannelProgressAttentionLine,
  isChannelProgressPriorityLine,
} from "./progress-draft-lines.js";
export type { ChannelProgressDraftLine } from "./progress-draft-lines.js";

export {
  getChannelStreamingConfigObject,
  resolveChannelStreamingNativeTransport,
} from "./streaming-config-readers.js";
export type { StreamingCompatEntry } from "./streaming-config-readers.js";

export type {
  ChannelDeliveryStreamingConfig,
  ChannelPreviewStreamingConfig,
  ChannelStreamingBlockConfig,
  ChannelStreamingProgressConfig,
  StreamingMode,
  TextChunkMode,
} from "../config/types.base.js";

// Runtime reads are nested-only; doctor migrates legacy streaming spellings.

function parsePreviewStreamingMode(value: unknown): StreamingMode | null {
  const normalized = normalizeOptionalLowercaseString(value);
  if (
    normalized === "off" ||
    normalized === "partial" ||
    normalized === "block" ||
    normalized === "progress"
  ) {
    return normalized;
  }
  return null;
}

function asProgressConfig(value: unknown): ChannelStreamingProgressConfig | undefined {
  return (asObjectRecord(value) as ChannelStreamingProgressConfig | null) ?? undefined;
}

function asCommandTextMode(value: unknown): ChannelStreamingCommandTextMode | undefined {
  return value === "raw" || value === "status" ? value : undefined;
}

const DEFAULT_PROGRESS_DRAFT_LABELS = ["Working"] as const;
const DEFAULT_PROGRESS_DRAFT_MAX_LINE_CHARS = 120;
// Narration is a short paragraph, not a compact tool line; it gets its own
// budget so the utility-model text is not mid-word truncated at line width.
const PROGRESS_DRAFT_NARRATION_MAX_CHARS = 280;

const NON_WORK_PROGRESS_TOOL_NAMES = new Set([
  "message",
  "messages",
  "reply",
  "send",
  "reaction",
  "react",
  "typing",
  "progress_card",
  "update_plan",
]);

export function isChannelProgressDraftWorkToolName(name: string | null | undefined): boolean {
  const normalized = normalizeOptionalLowercaseString(name);
  return Boolean(normalized && !NON_WORK_PROGRESS_TOOL_NAMES.has(normalized));
}

export type ChannelProgressLineOptions = {
  /** Whether generated tool details should use Markdown formatting. */
  markdown?: boolean;
  /** Detail shape for tool arguments shown in progress drafts. */
  detailMode?: "explain" | "raw";
  /** Whether command progress should show raw command text or status-only copy. */
  commandText?: ChannelStreamingCommandTextMode;
  /** Prefix tool rows with their text glyph; channels opt in, default plain. */
  toolIcons?: boolean;
};

export type AgentPlanStepStatus = "pending" | "in_progress" | "completed";

export type AgentPlanStep = {
  step: string;
  status: AgentPlanStepStatus;
};

type AgentPlanStepInput = AgentPlanStep | string;

function isAgentPlanStepStatus(value: unknown): value is AgentPlanStepStatus {
  return value === "pending" || value === "in_progress" || value === "completed";
}

/**
 * TODO(remove): normalizes the pre-2026.7.2 string plan-step wire shape to
 * pending typed steps. Bundled producers all emit typed steps, and
 * @openclaw/codex is force-updated with core, so this only covers a plugin
 * pinned against an update. Delete once that cannot happen.
 */
export function normalizeAgentPlanSteps(value: unknown): AgentPlanStep[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.flatMap((entry) => {
    if (typeof entry === "string") {
      const step = entry.trim();
      return step ? [{ step, status: "pending" as const }] : [];
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return [];
    }
    const rawStep = (entry as { step?: unknown }).step;
    const status = (entry as { status?: unknown }).status;
    const step = typeof rawStep === "string" ? rawStep.trim() : "";
    return step && isAgentPlanStepStatus(status) ? [{ step, status }] : [];
  });
}

const EMOJI_PREFIX_RE = /^\p{Extended_Pictographic}/u;

export type ChannelProgressDraftLineInput =
  | {
      event: "tool";
      itemId?: string;
      toolCallId?: string;
      name?: string;
      phase?: string;
      args?: Record<string, unknown>;
    }
  | {
      event: "item";
      itemId?: string;
      toolCallId?: string;
      itemKind?: string;
      hideFromChannelProgress?: boolean;
      suppressChannelProgress?: boolean;
      title?: string;
      name?: string;
      phase?: string;
      status?: string;
      summary?: string;
      progressText?: string;
      meta?: string;
      commandBearing?: boolean;
    }
  | {
      event: "plan";
      phase?: string;
      title?: string;
      explanation?: string;
      steps?: readonly AgentPlanStepInput[];
    }
  | {
      event: "approval";
      approvalId?: string;
      phase?: string;
      title?: string;
      command?: string;
      reason?: string;
      message?: string;
    }
  | {
      event: "command-output";
      itemId?: string;
      toolCallId?: string;
      phase?: string;
      title?: string;
      name?: string;
      status?: string;
      exitCode?: number | null;
    }
  | {
      event: "patch";
      itemId?: string;
      toolCallId?: string;
      phase?: string;
      title?: string;
      name?: string;
      added?: string[];
      modified?: string[];
      deleted?: string[];
      summary?: string;
    };

type ChannelProgressDraftLineKind = ChannelProgressDraftLineInput["event"];

type ProgressDraftLineMetadata = {
  correlationKey?: string;
  commandDetailCandidate?: string;
};
const progressDraftLineMetadata = new WeakMap<
  ChannelProgressDraftLine,
  ProgressDraftLineMetadata
>();

function compactStrings(values: readonly (string | undefined | null)[]): string[] {
  return values
    .map((value) => value?.replace(/\s+/g, " ").trim())
    .filter((value): value is string => Boolean(value));
}

function buildNamedProgressLine(
  kind: ChannelProgressDraftLineKind,
  name: string | undefined,
  metas: readonly (string | undefined | null)[] | undefined,
  options?: ChannelProgressLineOptions,
  fields?: {
    correlationKey?: string;
    commandDetailCandidate?: string;
    id?: string;
    status?: string;
    label?: string;
  },
): ChannelProgressDraftLine {
  const normalizedName = name?.trim() || "tool_call";
  const compactMetas = compactStrings(metas ?? []);
  // The formatter owns both halves: taking the detail from it keeps the line's
  // structured fields and its rendered text describing the same thing.
  const { text, detail } = formatToolAggregateParts(
    normalizedName,
    compactMetas.length ? compactMetas : undefined,
    { markdown: options?.markdown },
  );
  const display = resolveToolDisplay({ name: normalizedName });
  const line = {
    ...(fields?.id ? { id: fields.id } : {}),
    kind,
    text: fields?.label ?? text,
    label: fields?.label ?? display.label,
    // Plan and approval rows keep their plain status shape.
    ...(options?.toolIcons && kind !== "plan" && kind !== "approval"
      ? { icon: PROGRESS_TOOL_GLYPHS[display.icon] }
      : {}),
    ...(detail ? { detail } : {}),
    ...(fields?.status ? { status: fields.status } : {}),
    toolName: display.name,
  };
  setProgressDraftLineMetadata(line, fields?.correlationKey, fields?.commandDetailCandidate);
  if (fields?.label) {
    line.text = getProgressDraftLineText(line);
  }
  return line;
}

function setProgressDraftLineMetadata(
  line: ChannelProgressDraftLine,
  correlationKey: string | undefined,
  commandDetailCandidate?: string,
): void {
  const normalized = correlationKey?.trim();
  if (normalized || commandDetailCandidate) {
    progressDraftLineMetadata.set(line, { correlationKey: normalized, commandDetailCandidate });
  }
}

function copyProgressDraftLineMetadata(
  source: ChannelProgressDraftLine,
  target: ChannelProgressDraftLine,
  previous?: ChannelProgressDraftLine,
): void {
  const metadata = progressDraftLineMetadata.get(source);
  // Only correlation may fall back: the candidate belongs to the incoming output.
  setProgressDraftLineMetadata(
    target,
    metadata?.correlationKey ??
      (previous && progressDraftLineMetadata.get(previous)?.correlationKey),
    metadata?.commandDetailCandidate,
  );
}

const PROGRESS_ITEM_TOOL_NAMES = new Map([
  ["command", "exec"],
  ["patch", "apply_patch"],
  ["search", "web_search"],
  ["api", "api"],
  ["tool", "tool_call"],
]);

function isCommandProgressItem(input: Extract<ChannelProgressDraftLineInput, { event: "item" }>) {
  const itemKind = normalizeOptionalLowercaseString(input.itemKind);
  return (
    input.commandBearing === true || itemKind === "command" || isCommandBearingToolCall(input.name)
  );
}

function resolveProgressDraftLineId(
  input: {
    itemId?: string;
    toolCallId?: string;
  },
  useToolCallIdFallback = false,
): string | undefined {
  const itemId = input.itemId?.trim();
  const toolCallId = input.toolCallId?.trim();
  return itemId || (useToolCallIdFallback ? toolCallId : undefined);
}

function resolveCommandProgressCorrelationKey(input: { toolCallId?: string }): string | undefined {
  const toolCallId = input.toolCallId?.trim();
  return toolCallId ? `command:${toolCallId}` : undefined;
}

function isTerminalProgressStatus(status: string | undefined): boolean {
  const normalized = normalizeOptionalLowercaseString(status);
  return (
    normalized === "completed" ||
    normalized === "failed" ||
    normalized?.startsWith("exit ") === true
  );
}

function isEmptyReasoningProgressItem(
  input: Extract<ChannelProgressDraftLineInput, { event: "item" }>,
  meta: string | undefined,
): boolean {
  return (
    !meta &&
    normalizeOptionalLowercaseString(input.itemKind) === "analysis" &&
    normalizeOptionalLowercaseString(input.title) === "reasoning"
  );
}

function patchMetas(input: Extract<ChannelProgressDraftLineInput, { event: "patch" }>): string[] {
  const fileMetas = [...(input.added ?? []), ...(input.modified ?? []), ...(input.deleted ?? [])];
  return compactStrings([input.summary, ...fileMetas, input.title]);
}

function buildCommandOutputProgressLine(
  input: Extract<ChannelProgressDraftLineInput, { event: "command-output" }>,
  status: string | undefined,
  options?: ChannelProgressLineOptions,
): ChannelProgressDraftLine | undefined {
  const name = input.name ?? "exec";
  const correlationKey = resolveCommandProgressCorrelationKey(input);
  const detail = options?.commandText === "raw" ? compactStrings([input.title]) : [];
  // Compare a possible restatement before the formatter moves flags or adds Markdown.
  // Keep the actual title intact unless it matches an already displayed command.
  const commandMeta = detail[0]?.match(/^command\s+(.+)$/i)?.[1];
  const commandDetailCandidate = commandMeta
    ? formatToolAggregateParts(name, [commandMeta], { markdown: options?.markdown }).detail
    : undefined;
  const line = buildNamedProgressLine(input.event, name, detail, options, {
    correlationKey,
    commandDetailCandidate,
    id: resolveProgressDraftLineId(input, true),
    status,
  });
  if (!status || status === "completed") {
    return line;
  }
  if (!line.detail || line.detail === status) {
    line.detail = status;
  }
  line.text = formatToolAggregate(name, line.detail === status ? [status] : [status, line.detail], {
    markdown: options?.markdown,
  });
  return line;
}

export function formatChannelProgressDraftLine(
  input: ChannelProgressDraftLineInput,
  options?: ChannelProgressLineOptions,
): string | undefined {
  return buildChannelProgressDraftLine(input, options)?.text;
}

export function buildChannelProgressDraftLineForEntry(
  entry: StreamingCompatEntry | null | undefined,
  input: ChannelProgressDraftLineInput,
  options?: ChannelProgressLineOptions,
): ChannelProgressDraftLine | undefined {
  const line = buildChannelProgressDraftLine(input, {
    ...options,
    commandText: options?.commandText ?? resolveChannelStreamingPreviewCommandText(entry),
  });
  if (
    line?.toolName &&
    input.event === "item" &&
    !isCommandProgressItem(input) &&
    line.label === input.title?.trim()
  ) {
    const labelChars = Array.from(line.label).length;
    const surroundingChars = Array.from(line.text).length - labelChars;
    const labelLimit = Math.max(
      1,
      resolveChannelProgressDraftMaxLineChars(entry) - surroundingChars,
    );
    line.label = compactProgressLineDetail(line.label, labelLimit);
    line.text = line.label;
    line.text = getProgressDraftLineText(line);
  }
  return line;
}

export function formatChannelProgressDraftLineForEntry(
  entry: StreamingCompatEntry | null | undefined,
  input: ChannelProgressDraftLineInput,
  options?: ChannelProgressLineOptions,
): string | undefined {
  const line = buildChannelProgressDraftLineForEntry(entry, input, options);
  return line ? getProgressDraftLineText(line) : undefined;
}

export function buildChannelProgressDraftLine(
  input: ChannelProgressDraftLineInput,
  options?: ChannelProgressLineOptions,
): ChannelProgressDraftLine | undefined {
  switch (input.event) {
    case "tool": {
      // Plan/card tools publish one authoritative plan event after a successful
      // write. Generic argument rows would duplicate it and expose card markup.
      if (isAgentPlanProgressToolName(input.name)) {
        return undefined;
      }
      const itemId = input.itemId ?? (input.toolCallId ? `tool:${input.toolCallId}` : undefined);
      const commandBearing = isCommandBearingToolCall(input.name, input.args);
      const display = resolveToolDisplay({
        name: input.name,
        args: input.args,
        detailMode: options?.detailMode ?? "explain",
      });
      const { detail } = display.progress ?? display;
      return buildNamedProgressLine(
        input.event,
        input.name,
        [
          options?.commandText !== "raw" && commandBearing ? undefined : detail,
          input.phase && !input.name ? input.phase : undefined,
        ],
        options,
        {
          correlationKey: commandBearing ? resolveCommandProgressCorrelationKey(input) : undefined,
          id: itemId,
          label: display.progress?.label,
        },
      );
    }
    case "item": {
      const name =
        input.name ??
        PROGRESS_ITEM_TOOL_NAMES.get(normalizeOptionalLowercaseString(input.itemKind) ?? "");
      if (isAgentPlanProgressToolName(name)) {
        const status = normalizeOptionalLowercaseString(input.status);
        return status === "failed" || status === "error" || status === "blocked"
          ? buildNamedProgressLine(input.event, name, [], options, {
              id: resolveProgressDraftLineId(input),
              status,
            })
          : undefined;
      }
      const commandBearing = isCommandProgressItem(input);
      const meta =
        options?.commandText !== "raw" && commandBearing
          ? undefined
          : (input.meta ?? input.summary ?? input.progressText);
      if (isEmptyReasoningProgressItem(input, meta)) {
        return undefined;
      }
      if (name) {
        const line = buildNamedProgressLine(input.event, name, [meta], options, {
          correlationKey: commandBearing ? resolveCommandProgressCorrelationKey(input) : undefined,
          id: resolveProgressDraftLineId(input),
          status: input.status,
          label: commandBearing ? undefined : input.title?.trim(),
        });
        if (input.title?.trim() && !commandBearing) {
          line.detail =
            input.progressText ??
            input.summary ??
            (meta && !line.label.includes(meta) ? meta : undefined);
          line.text = getProgressDraftLineText(line);
        }
        return line;
      }
      const text = compactStrings([meta, input.title]).at(0);
      const id = resolveProgressDraftLineId(input);
      const correlationKey = commandBearing
        ? resolveCommandProgressCorrelationKey(input)
        : undefined;
      if (!text) {
        return undefined;
      }
      const line = {
        ...(id ? { id } : {}),
        kind: input.event,
        text,
        label: input.title?.trim() || input.itemKind?.trim() || "Update",
        ...(input.status ? { status: input.status } : {}),
      };
      setProgressDraftLineMetadata(line, correlationKey);
      return line;
    }
    case "plan": {
      if (input.phase !== undefined && input.phase !== "update") {
        return undefined;
      }
      return buildNamedProgressLine(
        input.event,
        "progress_card",
        [
          input.explanation,
          normalizeAgentPlanSteps(input.steps)?.[0]?.step,
          input.title ?? "planning",
        ],
        options,
      );
    }
    case "approval": {
      if (input.phase !== undefined && input.phase !== "requested") {
        return undefined;
      }
      return buildNamedProgressLine(
        input.event,
        "approval",
        [input.command, input.message, input.reason, input.title ?? "approval requested"],
        options,
        { status: "requested", id: input.approvalId ? `approval:${input.approvalId}` : undefined },
      );
    }
    case "command-output": {
      if (input.phase !== undefined && input.phase !== "end") {
        return undefined;
      }
      const status =
        input.exitCode === 0
          ? "completed"
          : input.exitCode != null
            ? `exit ${input.exitCode}`
            : input.status;
      return buildCommandOutputProgressLine(input, status, options);
    }
    case "patch": {
      if (input.phase !== undefined && input.phase !== "end") {
        return undefined;
      }
      return buildNamedProgressLine(
        input.event,
        input.name ?? "apply_patch",
        patchMetas(input),
        options,
        { id: input.itemId ?? input.toolCallId },
      );
    }
  }
  return undefined;
}

export function resolveChannelStreamingBlockEnabled(
  entry: StreamingCompatEntry | null | undefined,
): boolean | undefined;
export function resolveChannelStreamingBlockEnabled(
  entry: StreamingCompatEntry | null | undefined,
  previewPolicy: {
    previewAvailable: boolean;
    blockStreamingDefault?: "off" | "on";
  },
): boolean;
export function resolveChannelStreamingBlockEnabled(
  entry: StreamingCompatEntry | null | undefined,
  previewPolicy?: {
    previewAvailable: boolean;
    blockStreamingDefault?: "off" | "on";
  },
): boolean | undefined {
  const explicitBlockStreaming = asBoolean(getChannelStreamingConfigObject(entry)?.block?.enabled);
  if (typeof explicitBlockStreaming === "boolean" || !previewPolicy) {
    return explicitBlockStreaming;
  }
  // Explicit channel choices beat the inherited agent default. Keep availability
  // in the decision so a turn that cannot render a preview may still use blocks.
  const explicitPreviewMode = parsePreviewStreamingMode(
    getChannelStreamingConfigObject(entry)?.mode,
  );
  if (
    previewPolicy.previewAvailable &&
    explicitPreviewMode !== null &&
    explicitPreviewMode !== "off"
  ) {
    return false;
  }
  return previewPolicy.blockStreamingDefault === "on";
}

export function resolveChannelStreamingBlockCoalesce(
  entry: StreamingCompatEntry | null | undefined,
): BlockStreamingCoalesceConfig | undefined {
  const coalesce = asObjectRecord(getChannelStreamingConfigObject(entry)?.block?.coalesce);
  return (coalesce as BlockStreamingCoalesceConfig | null) ?? undefined;
}

export function resolveChannelStreamingPreviewChunk(
  entry: StreamingCompatEntry | null | undefined,
): BlockStreamingChunkConfig | undefined {
  const chunk = asObjectRecord(getChannelStreamingConfigObject(entry)?.preview?.chunk);
  return (chunk as BlockStreamingChunkConfig | null) ?? undefined;
}

export function readChannelStreamingToolProgress(
  entry: StreamingCompatEntry | null | undefined,
  mode: StreamingMode,
): boolean | undefined {
  const config = getChannelStreamingConfigObject(entry);
  if (mode === "progress") {
    return asBoolean(config?.progress?.toolProgress) ?? asBoolean(config?.preview?.toolProgress);
  }
  return asBoolean(config?.preview?.toolProgress);
}

/**
 * The shipped SDK default keeps tool rows visible. Bundled callers pass their
 * mode-specific default so progress drafts can stay quiet.
 */
export function resolveChannelStreamingPreviewToolProgress(
  entry: StreamingCompatEntry | null | undefined,
  defaultValue = true,
  /**
   * The channel's resolved stream mode. Only the caller knows it: channels pick
   * their own default when `streaming.mode` is unset (Telegram uses "progress",
   * Discord uses "off", and Slack uses "progress"), and this helper has no
   * channel identity to guess with. Omitting it reads the configured mode and
   * treats unset as "partial".
   */
  mode?: StreamingMode,
): boolean {
  return (
    readChannelStreamingToolProgress(
      entry,
      mode ?? resolveChannelPreviewStreamMode(entry, "partial"),
    ) ?? defaultValue
  );
}

export function resolveChannelStreamingProgressCommentary(
  entry: StreamingCompatEntry | null | undefined,
  defaultValue = false,
  /**
   * The channel's resolved stream mode, for the same reason
   * resolveChannelStreamingPreviewToolProgress takes one: only the caller knows
   * which default applies when `streaming.mode` is unset. Guessing "partial"
   * here made `progress.commentary: true` a silent no-op on the progress-draft
   * channels, such as Telegram, whose own default is "progress".
   */
  mode?: StreamingMode,
): boolean {
  const config = getChannelStreamingConfigObject(entry);
  const effectiveMode = mode ?? resolveChannelPreviewStreamMode(entry, "partial");
  if (effectiveMode !== "progress") {
    return false;
  }
  const progress = asObjectRecord(config?.progress);
  return asBoolean(progress?.commentary) ?? defaultValue;
}

// Pure toggle: progress-mode gating stays with the caller because channels
// resolve their own default stream mode.
export function resolveChannelStreamingProgressNarration(
  entry: StreamingCompatEntry | null | undefined,
  defaultValue = true,
): boolean {
  const progress = asObjectRecord(getChannelStreamingConfigObject(entry)?.progress);
  return asBoolean(progress?.narration) ?? defaultValue;
}

export function resolveChannelStreamingPreviewCommandText(
  entry: StreamingCompatEntry | null | undefined,
  defaultValue: ChannelStreamingCommandTextMode = "status",
): ChannelStreamingCommandTextMode {
  const config = getChannelStreamingConfigObject(entry);
  return (
    asCommandTextMode(config?.progress?.commandText) ??
    asCommandTextMode(config?.preview?.commandText) ??
    defaultValue
  );
}

export function resolveChannelStreamingSuppressDefaultToolProgressMessages(
  entry: StreamingCompatEntry | null | undefined,
  options?: {
    draftStreamActive?: boolean;
    mode?: StreamingMode;
    previewToolProgressEnabled?: boolean;
    previewStreamingEnabled?: boolean;
  },
): boolean {
  if (options?.draftStreamActive === false || options?.previewStreamingEnabled === false) {
    return false;
  }
  const mode = options?.mode ?? resolveChannelPreviewStreamMode(entry, "off");
  if (mode === "off") {
    return false;
  }
  if (mode === "progress") {
    return true;
  }
  if (options?.draftStreamActive === true) {
    return true;
  }
  return options?.previewToolProgressEnabled ?? resolveChannelStreamingPreviewToolProgress(entry);
}

export function resolveChannelPreviewStreamMode(
  entry: StreamingCompatEntry | null | undefined,
  defaultMode: StreamingMode,
): StreamingMode {
  return parsePreviewStreamingMode(getChannelStreamingConfigObject(entry)?.mode) ?? defaultMode;
}

export function resolveChannelProgressDraftConfig(
  entry: StreamingCompatEntry | null | undefined,
): ChannelStreamingProgressConfig {
  return asProgressConfig(getChannelStreamingConfigObject(entry)?.progress) ?? {};
}

export function resolveChannelProgressDraftLabel(params: {
  entry?: StreamingCompatEntry | null;
  seed?: string;
  random?: () => number;
  narration?: string;
}): string | undefined {
  const progress = resolveChannelProgressDraftConfig(params.entry);
  if (
    progress.label === false ||
    (params.narration && progress.label === undefined && progress.labels === undefined)
  ) {
    return undefined;
  }
  const normalizedLabel =
    typeof progress.label === "string" ? normalizeOptionalLowercaseString(progress.label) : null;
  if (typeof progress.label === "string" && progress.label.trim() && normalizedLabel !== "auto") {
    return progress.label.trim();
  }
  const labels = normalizeTrimmedStringList(progress.labels);
  // The callback sees selection inputs, not the outer channel arguments.
  const selection = {
    labels: labels.length > 0 ? labels : undefined,
    seed: params.seed,
    random: params.random,
  };
  const candidates = selection.labels ?? DEFAULT_PROGRESS_DRAFT_LABELS;
  const index =
    selection.seed && selection.seed.length > 0
      ? fnv1aUtf16(selection.seed) % candidates.length
      : Math.floor(Math.max(0, Math.min(0.999999, selection.random?.() ?? 0)) * candidates.length);
  return candidates[index] ?? candidates[0];
}

export function resolveChannelProgressDraftMaxLines(
  entry: StreamingCompatEntry | null | undefined,
  defaultValue = 8,
): number {
  return asPositiveInteger(resolveChannelProgressDraftConfig(entry).maxLines) ?? defaultValue;
}

export function resolveChannelProgressDraftMaxLineChars(
  entry: StreamingCompatEntry | null | undefined,
  defaultValue = DEFAULT_PROGRESS_DRAFT_MAX_LINE_CHARS,
): number {
  return asPositiveInteger(resolveChannelProgressDraftConfig(entry).maxLineChars) ?? defaultValue;
}

function compactProgressLineDetail(detail: string, maxChars: number): string {
  const chars = Array.from(sliceUtf16Safe(detail, 0, (maxChars + 1) * 2));
  if (chars.length <= maxChars) {
    return detail;
  }
  if (maxChars <= 1) {
    return "…";
  }
  const keepStart = Math.max(1, Math.ceil((maxChars - 1) * 0.45));
  const keepEnd = Math.max(1, maxChars - keepStart - 1);
  const rawStart = chars.slice(0, keepStart).join("").trimEnd();
  const start =
    rawStart.length > 8 && /\s+\S+$/.test(rawStart) ? rawStart.replace(/\s+\S+$/, "") : rawStart;
  const tail = Array.from(sliceUtf16Safe(detail, -keepEnd * 2))
    .slice(-keepEnd)
    .join("");
  return `${start}…${tail.trimStart()}`;
}

function removeUnbalancedInlineBackticks(value: string): string {
  const backtickCount = value.match(/`/g)?.length ?? 0;
  if (backtickCount % 2 === 0) {
    return value;
  }
  return value.trimStart().startsWith("`") ? value.replaceAll("`", "'") : value.replaceAll("`", "");
}

function repairCompactedProgressMarkdown(value: string): string {
  const withoutDanglingBackticks = removeUnbalancedInlineBackticks(value);
  const trimmedStart = withoutDanglingBackticks.trimStart();
  if (!trimmedStart.startsWith("_") || trimmedStart.endsWith("_")) {
    return withoutDanglingBackticks;
  }
  const underscoreCount = trimmedStart.match(/_/g)?.length ?? 0;
  if (underscoreCount % 2 === 0) {
    return withoutDanglingBackticks;
  }
  const leadingWhitespace = withoutDanglingBackticks.slice(
    0,
    withoutDanglingBackticks.length - trimmedStart.length,
  );
  return `${leadingWhitespace}${trimmedStart.slice(1)}`;
}

export function compactChannelProgressDraftLine(line: string, maxChars: number): string {
  const normalized = line.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }
  // Two UTF-16 units per code point retain the full budget plus an overflow sentinel.
  const chars = Array.from(sliceUtf16Safe(normalized, 0, (Math.max(0, maxChars) + 1) * 2));
  if (chars.length <= maxChars) {
    return normalized;
  }
  if (maxChars <= 1) {
    return "…";
  }

  const compactWithPrefix = (prefix: string, detail: string): string | undefined => {
    const prefixChars = Array.from(sliceUtf16Safe(prefix, 0, (maxChars + 1) * 2)).length;
    const detailLimit = maxChars - prefixChars;
    if (detailLimit < 8) {
      return undefined;
    }
    // Keep the stable tool label/icon visible while trimming volatile command
    // detail; this reduces progress draft edit churn in chat UIs.
    return repairCompactedProgressMarkdown(
      `${prefix}${compactProgressLineDetail(detail, detailLimit)}`,
    );
  };

  const splitIndex = normalized.indexOf(": ");
  if (splitIndex > 0) {
    const prefix = normalized.slice(0, splitIndex + 2);
    const compact = compactWithPrefix(prefix, normalized.slice(splitIndex + 2));
    if (compact) {
      return compact;
    }
  }

  return repairCompactedProgressMarkdown(compactProgressText(normalized, maxChars, chars));
}

export function selectPlanChecklistSteps(
  steps: readonly AgentPlanStep[],
  options: { maxLines: number },
): { steps: AgentPlanStep[]; summary?: string } {
  const normalizedSteps = steps
    .map((entry, index) => ({ ...entry, step: entry.step.replace(/\s+/g, " ").trim(), index }))
    .filter((entry) => entry.step);
  if (normalizedSteps.length === 0 || options.maxLines <= 0) {
    return { steps: [] };
  }
  if (normalizedSteps.length <= options.maxLines) {
    return { steps: normalizedSteps };
  }
  const availableSteps = Math.max(0, options.maxLines - 1);
  const pendingSteps = normalizedSteps.filter((entry) => entry.status !== "completed");
  const activeStep =
    availableSteps > 0 ? pendingSteps.find((entry) => entry.status === "in_progress") : undefined;
  const pendingSlots = Math.max(0, availableSteps - (activeStep ? 1 : 0));
  // slice(-0) would return the whole array and blow past the line cap.
  const pendingTail =
    pendingSlots === 0
      ? []
      : pendingSteps.filter((entry) => entry !== activeStep).slice(-pendingSlots);
  const visiblePending = [...(activeStep ? [activeStep] : []), ...pendingTail];
  const completedSlots = Math.max(0, availableSteps - visiblePending.length);
  const recentCompleted =
    completedSlots > 0
      ? normalizedSteps.filter((entry) => entry.status === "completed").slice(-completedSlots)
      : [];
  const visibleSteps = [...recentCompleted, ...visiblePending].toSorted(
    (a, b) => a.index - b.index,
  );
  const completedCount = normalizedSteps.length - pendingSteps.length;
  return { steps: visibleSteps, summary: `${completedCount}/${normalizedSteps.length} done` };
}

export function formatPlanChecklistLines(
  steps: readonly AgentPlanStep[],
  options: {
    maxLines: number;
    maxLineChars: number;
    /** @deprecated v2026.9.1 SDK option; retain until a breaking SDK release. */
    plain?: boolean;
  },
): string[] {
  const selected = selectPlanChecklistSteps(steps, options);
  const markers = options.plain
    ? { completed: "Completed:", in_progress: "In progress:", pending: "Pending:" }
    : { completed: "✅", in_progress: "▸", pending: "▢" };
  return [
    ...(selected.summary ? [`${options.plain ? "" : "✅ "}${selected.summary}`] : []),
    ...selected.steps.map((entry) => `${markers[entry.status]} ${entry.step}`),
  ].map((line) => compactChannelProgressDraftLine(line, options.maxLineChars));
}

export function normalizeChannelProgressDraftLineIdentity(
  line: string | ChannelProgressDraftLine | undefined,
): string {
  const text = typeof line === "string" ? line : line ? getProgressDraftLineText(line) : undefined;
  return (
    text
      ?.replace(/`([^`]+)`/gu, "$1")
      .replace(/\s+/g, " ")
      .trim() ?? ""
  );
}

export function mergeChannelProgressDraftLine<TLine extends string | ChannelProgressDraftLine>(
  lines: TLine[],
  line: TLine,
  params: { maxLines: number },
): TLine[] {
  // The shipped SDK lacks the compositor's effective preview mode and keeps its attention policy.
  return mergeProgressDraftLine(lines, line, params.maxLines, isChannelProgressAttentionLine);
}

export function mergeChannelProgressDraftLineForStreaming<
  TLine extends string | ChannelProgressDraftLine,
>(lines: TLine[], line: TLine, params: { maxLines: number }): TLine[] {
  return mergeProgressDraftLine(lines, line, params.maxLines, isChannelProgressPriorityLine);
}

function mergeProgressDraftLine<TLine extends string | ChannelProgressDraftLine>(
  lines: TLine[],
  line: TLine,
  limit: number,
  isPriorityLine: typeof isChannelProgressAttentionLine,
): TLine[] {
  const normalized = normalizeChannelProgressDraftLineIdentity(line);
  if (!normalized) {
    return lines;
  }
  const maxLines = Math.max(1, limit);
  const lineKeys = resolveProgressDraftLineMergeKeys(line);
  if (lineKeys.length > 0) {
    const existingIndex = lines.findIndex((entry) =>
      resolveProgressDraftLineMergeKeys(entry).some((entryKey) => lineKeys.includes(entryKey)),
    );
    if (existingIndex >= 0) {
      const existing = expectDefined(lines[existingIndex], "lines entry at existing index");
      const replacement = keepProgressDraftLineId(
        existing,
        mergeProgressDraftLineUpdate(existing, line),
      );
      if (replacement === existing) {
        return lines;
      }
      const next = [...lines];
      next[existingIndex] = replacement;
      return limitProgressDraftLines(next, maxLines, isPriorityLine);
    }
  } else {
    const previous = lines.at(-1);
    if (previous && normalizeChannelProgressDraftLineIdentity(previous) === normalized) {
      return lines;
    }
  }
  return limitProgressDraftLines([...lines, line], maxLines, isPriorityLine);
}

function limitProgressDraftLines<TLine extends string | ChannelProgressDraftLine>(
  lines: TLine[],
  maxLines: number,
  isPriorityLine: typeof isChannelProgressAttentionLine,
): TLine[] {
  let attentionSlots = maxLines;
  let ordinarySlots = Math.max(0, maxLines - lines.filter(isPriorityLine).length);
  // Keep attention through tool/commentary bursts without changing arrival order.
  return lines
    .toReversed()
    .filter((line) => (isPriorityLine(line) ? attentionSlots-- > 0 : ordinarySlots-- > 0))
    .toReversed();
}

// Preserve a matching command description, including after its terminal item.
// Titleless recovery must still replace terminal failure text rather than retain it.
function mergeProgressDraftLineUpdate<TLine extends string | ChannelProgressDraftLine>(
  previous: TLine,
  line: TLine,
): TLine {
  if (typeof previous !== "object" || typeof line !== "object") {
    return line;
  }
  if (line.kind !== "command-output" || !line.status) {
    return line;
  }
  const previousDetail = previous.detail?.trim();
  const incomingDetail = line.detail?.trim();
  if (
    !previousDetail ||
    previousDetail === previous.status ||
    incomingDetail === previousDetail ||
    (incomingDetail &&
      incomingDetail !== line.status &&
      progressDraftLineMetadata.get(line)?.commandDetailCandidate !== previousDetail)
  ) {
    return line;
  }
  if (
    isTerminalProgressStatus(previous.status) &&
    (!incomingDetail || incomingDetail === line.status)
  ) {
    return line;
  }
  const replacement = {
    ...line,
    detail: previousDetail,
  };
  replacement.text = getProgressDraftLineText(replacement);
  copyProgressDraftLineMetadata(line, replacement, previous);
  return replacement;
}

/**
 * A line keeps the id it was created with. The agent keys one tool call's
 * item families separately (`tool:<call>`, `command:<call>`) and correlation
 * merges them into one line; a channel that keys native rows on the line id
 * (Slack task cards) would otherwise open a new row when a later family
 * takes the line over. Later events still match through the correlation key.
 */
function keepProgressDraftLineId<TLine extends string | ChannelProgressDraftLine>(
  previous: TLine,
  replacement: TLine,
): TLine {
  if (typeof previous !== "object" || typeof replacement !== "object") {
    return replacement;
  }
  const previousId = previous.id?.trim();
  if (!previousId || previousId === replacement.id) {
    return replacement;
  }
  const kept = { ...replacement, id: previousId };
  copyProgressDraftLineMetadata(replacement, kept, previous);
  return kept;
}

function resolveProgressDraftLineMergeKeys(line: string | ChannelProgressDraftLine): string[] {
  if (typeof line !== "object") {
    return [];
  }
  const keys = [progressDraftLineMetadata.get(line)?.correlationKey, line.id]
    .map((key) => key?.trim())
    .filter((key): key is string => Boolean(key));
  return [...new Set(keys)];
}

type ChannelProgressDraftTextParams = {
  /** @deprecated v2026.9.1 SDK presentation; retain until a breaking SDK release. */
  presentation?: "summary";
  /** Channel streaming config source for progress label and bounds. */
  entry?: StreamingCompatEntry | null;
  /** Ordered progress lines to render. */
  lines: Array<string | ChannelProgressDraftLine>;
  /** Stable seed used when choosing automatic progress labels. */
  seed?: string;
  /** Random source used when choosing automatic progress labels. */
  random?: () => number;
  /** Optional formatter applied after line compaction. */
  formatLine?: (line: string) => string;
  /** Literal transport encoding, applied after compaction to prepared plain text. */
  formatPlainText?: (text: string) => string;
  /** Exposes the same ordered blocks to native renderers without parsing composed text. */
  onPreparedBlocks?: (blocks: Array<{ text: string; format: "plain" | "markdown" }>) => void;
  /** Prefix used for plain progress lines that lack their own icon. */
  bullet?: string;
  /** Status headline rendered above the plan and activity rows. */
  narration?: string;
  narrationFormat?: "plain";
  /** Latest full plan snapshot, rendered independently from rolling tool lines. */
  plan?: readonly AgentPlanStep[];
  diffStat?: ChannelProgressDraftDiffStat;
};

export function formatChannelProgressDraftText(params: ChannelProgressDraftTextParams): string {
  return formatProgressDraftText(params, isChannelProgressAttentionLine);
}

export function formatChannelProgressDraftTextForStreaming(
  params: ChannelProgressDraftTextParams,
): string {
  return formatProgressDraftText(params, isChannelProgressPriorityLine, true);
}

function formatProgressDraftText(
  params: ChannelProgressDraftTextParams,
  isPriorityLine: typeof isChannelProgressAttentionLine,
  reserveRollingLine = false,
): string {
  const narration = compactProgressText(
    params.narration?.replace(/\s+/g, " ").trim() ?? "",
    PROGRESS_DRAFT_NARRATION_MAX_CHARS,
  );
  const maxLines = resolveChannelProgressDraftMaxLines(params.entry);
  const maxLineChars = resolveChannelProgressDraftMaxLineChars(params.entry);
  const formatLine = params.formatLine ?? ((line: string) => line);
  const attention = params.lines.filter(isPriorityLine);
  const planLines = formatPlanChecklistLines(params.plan ?? [], {
    maxLines:
      maxLines - Math.max(attention.length, reserveRollingLine && params.lines.length ? 1 : 0),
    maxLineChars,
    plain: params.presentation === "summary",
  }).map(formatLine);
  const resolvedLabel = resolveChannelProgressDraftLabel({
    entry: params.entry,
    seed: params.seed,
    random: params.random,
    narration,
  });
  // The status headline sits above the rolling lines instead of replacing them:
  // a headline-only draft reads as "the agent is quiet" even while tools run.
  const statusHeadline = narration
    ? params.narrationFormat === "plain"
      ? (params.formatPlainText ?? escapeMarkdownText)(narration)
      : formatLine(narration)
    : "";
  const bullet = params.bullet ?? "•";
  const toolLineBudget = planLines.length > 0 ? Math.max(0, maxLines - planLines.length) : maxLines;
  // Attention owns capacity before plans and routine progress consume the window.
  const visibleLines = [...params.lines.filter((line) => !isPriorityLine(line)), ...attention];
  const renderedToolLines = visibleLines
    .map((line) => {
      if (params.presentation === "summary") {
        if (typeof line === "string") {
          return undefined;
        }
        const text =
          line.kind === "approval"
            ? `Approval required: ${line.detail || line.label}`
            : isChannelProgressAttentionLine(line)
              ? [line.label, line.detail, line.status].filter(Boolean).join(" — ")
              : line.id === "reasoning" || line.id?.startsWith("commentary:")
                ? line.text
                : undefined;
        return text ? formatLine(compactChannelProgressDraftLine(text, maxLineChars)) : undefined;
      }
      const lineText = typeof line === "string" ? line : getProgressDraftLineText(line);
      const text =
        typeof line !== "string" &&
        isShellToolDisplayName(line.toolName) &&
        lineText.indexOf(": ") <= 0
          ? repairCompactedProgressMarkdown(
              compactProgressLineDetail(lineText.replace(/\s+/g, " ").trim(), maxLineChars),
            )
          : compactChannelProgressDraftLine(lineText, maxLineChars);
      if (!text) {
        return undefined;
      }
      const prefix = typeof line === "object" && line !== null ? line.prefix !== false : true;
      const formatted = formatLine(text);
      return prefix && !EMOJI_PREFIX_RE.test(text) ? `${bullet} ${formatted}` : formatted;
    })
    .filter((line): line is string => Boolean(line));
  // Budget 0 is handled before the slice: slice(-0) returns every line.
  const rollingLines = toolLineBudget === 0 ? [] : renderedToolLines.slice(-toolLineBudget);
  const diffStat =
    rollingLines.length + planLines.length < maxLines
      ? formatChannelProgressDraftDiffStat(params.diffStat)
      : undefined;
  // The label is a block, not a line: it yields its slot once real work lines
  // fill the window, which is why a busy draft shows work instead of a title.
  const labelBlock =
    resolvedLabel && (planLines.length > 0 || rollingLines.length + (diffStat ? 1 : 0) < maxLines)
      ? compactChannelProgressDraftLine(resolvedLabel, maxLineChars)
      : undefined;
  const rollingBlock = [
    ...rollingLines,
    ...planLines,
    ...(diffStat ? [formatLine(compactChannelProgressDraftLine(diffStat, maxLineChars))] : []),
  ].join("\n");
  const blocks: Array<{ text: string; format: "plain" | "markdown" }> = [];
  if (labelBlock) {
    blocks.push({ text: labelBlock, format: "markdown" });
  }
  if (statusHeadline) {
    blocks.push({
      text: params.narrationFormat === "plain" ? narration : statusHeadline,
      format: params.narrationFormat === "plain" ? "plain" : "markdown",
    });
  }
  if (rollingBlock) {
    blocks.push({ text: rollingBlock, format: "markdown" });
  }
  params.onPreparedBlocks?.(blocks);
  return [labelBlock, statusHeadline, rollingBlock].filter(Boolean).join("\n\n");
}
