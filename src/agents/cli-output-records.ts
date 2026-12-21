import { extractBalancedJsonFragments, safeParseJsonRecord } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { CliBackendConfig } from "../plugins/cli-backend.types.js";
import { readTrimmedStringAlias } from "../utils/string-readers.js";
import type {
  CliOutput,
  CliPlanLimit,
  CliTerminalFailure,
  CliToolUseStartDelta,
  CliUsage,
} from "./cli-output-contracts.js";
import { normalizeUsage, type NormalizedUsage, type UsageLike } from "./usage.js";

export function isCliTokenCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function readCliOutputCount(raw: UsageLike) {
  return (
    raw.output ??
    raw.outputTokens ??
    raw.output_tokens ??
    raw.completionTokens ??
    raw.completion_tokens ??
    raw.predicted_n ??
    raw.timings?.predicted_n
  );
}

export function readCliTotalCount(raw: UsageLike) {
  return raw.total ?? raw.totalTokens ?? raw.total_tokens;
}

function completeMeasurement(raw: UsageLike | undefined): boolean {
  if (!raw || raw.usageReport?.state === "unavailable") {
    return false;
  }
  const total = readCliTotalCount(raw);
  const input =
    raw.input ??
    raw.inputTokens ??
    raw.input_tokens ??
    raw.promptTokens ??
    raw.prompt_tokens ??
    raw.prompt_n ??
    raw.timings?.prompt_n;
  return total !== undefined
    ? isCliTokenCount(total)
    : isCliTokenCount(input) && isCliTokenCount(readCliOutputCount(raw));
}

export function measureCliUsage(raw: UsageLike) {
  const normalized = normalizeUsage(raw);
  const positive = readCliUsage({ usage: raw });
  const complete = completeMeasurement(raw);
  const known =
    positive ??
    (complete ? { ...normalized, usageReport: { state: "available" as const } } : undefined);
  return { normalized, positive, complete, known };
}

export function readCliUsageMeasurement(parsed: Record<string, unknown>) {
  let supplied = false;
  for (const raw of [
    isRecord(parsed.message) ? parsed.message.usage : undefined,
    parsed.usage,
    parsed.stats,
  ]) {
    if (isRecord(raw)) {
      supplied = true;
      const measurement = measureCliUsage(raw);
      if (measurement.known) {
        return { supplied, ...measurement };
      }
    }
  }
  const models =
    isRecord(parsed.stats) && isRecord(parsed.stats.models)
      ? Object.values(parsed.stats.models)
      : undefined;
  if (models) {
    let complete = models.length > 0;
    let measured = false;
    let total = 0;
    for (const model of models) {
      const tokens = isRecord(model) && isRecord(model.tokens) ? model.tokens.total : undefined;
      const errors = isRecord(model) && isRecord(model.api) ? model.api.totalErrors : undefined;
      if (errors !== undefined && (!isCliTokenCount(errors) || errors !== 0)) {
        complete = false;
      }
      if (
        typeof tokens !== "number" ||
        !isCliTokenCount(tokens) ||
        !isCliTokenCount(total + tokens)
      ) {
        complete = false;
        continue;
      }
      measured = true;
      total += tokens;
    }
    const known: NormalizedUsage | undefined = measured ? { total } : undefined;
    return { supplied: true, complete, known, normalized: known, positive: undefined };
  }
  return {
    supplied,
    complete: false,
    known: undefined,
    positive: undefined,
    normalized: undefined,
  };
}

export function isClaudeCliProvider(providerId: string): boolean {
  return normalizeLowercaseStringOrEmpty(providerId) === "claude-cli";
}

export function isGeminiStreamJsonDialect(
  params: Parameters<typeof supportsCliJsonlToolEvents>[0],
): boolean {
  return (
    params.backend.jsonlDialect === "gemini-stream-json" ||
    normalizeLowercaseStringOrEmpty(params.providerId) === "google-gemini-cli"
  );
}

export function isClaudeStreamJsonDialect(
  params: Parameters<typeof supportsCliJsonlToolEvents>[0],
): boolean {
  if (params.backend.jsonlDialect) {
    return params.backend.jsonlDialect === "claude-stream-json";
  }
  return isClaudeCliProvider(params.providerId);
}

export function supportsCliJsonlToolEvents(params: {
  backend: CliBackendConfig;
  providerId: string;
}): boolean {
  return (
    params.backend.jsonlDialect === "claude-stream-json" ||
    isClaudeCliProvider(params.providerId) ||
    isGeminiStreamJsonDialect(params)
  );
}

export function isClaudeSyntheticNoResponse(parsed: Record<string, unknown>): boolean {
  if (parsed.type !== "assistant" || !isRecord(parsed.message)) {
    return false;
  }
  const message = parsed.message;
  return (
    message.model === "<synthetic>" &&
    Array.isArray(message.content) &&
    message.content.length === 1 &&
    isRecord(message.content[0]) &&
    message.content[0].type === "text" &&
    message.content[0].text === "No response requested."
  );
}

export function normalizeClaudeObservedModel(model: unknown): string | undefined {
  if (typeof model !== "string") {
    return undefined;
  }
  const trimmed = model.trim();
  return trimmed && trimmed !== "<synthetic>" ? trimmed : undefined;
}

export function decodeCliRecords(raw: string): Record<string, unknown>[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }

  const fullRecord = safeParseJsonRecord(trimmed);
  if (fullRecord) {
    return [fullRecord];
  }

  const parsedRecords: Record<string, unknown>[] = [];
  for (const { json } of extractBalancedJsonFragments(trimmed, {
    openers: ["{"],
    skipQuotedOpeners: true,
  })) {
    const parsed = safeParseJsonRecord(json);
    if (parsed) {
      parsedRecords.push(parsed);
    }
  }

  return parsedRecords;
}

export function readNestedErrorMessage(parsed: Record<string, unknown>): string | undefined {
  if (isRecord(parsed.error)) {
    const errorMessage = readNestedErrorMessage(parsed.error);
    if (errorMessage) {
      return errorMessage;
    }
  }
  for (const value of [parsed.message, parsed.error]) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

function unwrapCliErrorText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  for (const parsed of decodeCliRecords(trimmed)) {
    const nested = readNestedErrorMessage(parsed);
    if (nested) {
      return nested;
    }
  }
  return trimmed;
}

function normalizeCliUsageRecord(raw: unknown): CliUsage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const usageRaw = raw as UsageLike;
  const usage = normalizeUsage(usageRaw);
  if (!usage) {
    return undefined;
  }
  const reportedInputTotal = [
    usageRaw.inputTokens,
    usageRaw.input_tokens,
    usageRaw.promptTokens,
    usageRaw.prompt_tokens,
  ].some((value) => typeof value === "number" && value > 0);
  const cacheAdjustedInput =
    usage.input === 0 && reportedInputTotal && Boolean(usage.cacheRead || usage.cacheWrite);
  const cliUsage: CliUsage = {
    input: cacheAdjustedInput ? 0 : usage.input || undefined,
    output: usage.output || undefined,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    ...(usage.cacheUnmeasuredInput !== undefined
      ? { cacheUnmeasuredInput: usage.cacheUnmeasuredInput }
      : {}),
    cacheWrite1h: usage.cacheWrite1h || undefined,
    total: usage.total || undefined,
  };
  if (!Object.values(cliUsage).some((value) => typeof value === "number" && value > 0)) {
    return undefined;
  }
  return usage.cacheTelemetry ? { ...cliUsage, cacheTelemetry: usage.cacheTelemetry } : cliUsage;
}

export function createClaudeTaskResultFilter() {
  const parentTools = new Set<string>();
  type Task = { runId?: string; current: boolean; foreground: boolean };
  const started = new Map<string, Task>();
  const pending = new Map<string, Task>();
  let currentQuery = true;
  let replayedTaskId: string | undefined;
  const admit = (record: Record<string, unknown>): boolean => {
    if (record.type === "system" && !isClaudeSubagentRecord(record)) {
      if (record.subtype === "background_tasks_changed" && Array.isArray(record.tasks)) {
        for (const entry of record.tasks) {
          const task =
            isRecord(entry) && typeof entry.task_id === "string"
              ? started.get(entry.task_id)
              : undefined;
          if (task) {
            task.foreground = false;
          }
        }
      }
      if (typeof record.task_id === "string") {
        const id = record.task_id;
        const runId = typeof record.run_id === "string" ? record.run_id : undefined;
        const hasTool = typeof record.tool_use_id === "string";
        const parentTool =
          typeof record.tool_use_id === "string" && parentTools.has(record.tool_use_id);
        if (record.subtype === "task_started") {
          started.set(id, {
            runId,
            current: parentTool,
            foreground: record.is_backgrounded === false,
          });
        } else if (record.subtype === "task_notification") {
          const task = started.get(id);
          const sameRun = !runId || !task?.runId || runId === task.runId;
          if (record.status === "stopped" || (sameRun && task?.foreground)) {
            pending.delete(id);
          } else {
            pending.set(id, {
              runId: runId ?? task?.runId,
              current: sameRun && (hasTool ? parentTool : task?.current === true),
              foreground: false,
            });
          }
        }
      }
    }
    const origin = isRecord(record.origin) ? record.origin : undefined;
    if (record.type === "user" && record.isReplay === true && !isClaudeSubagentRecord(record)) {
      const content = isRecord(record.message) ? record.message.content : undefined;
      const first = Array.isArray(content) ? content[0] : undefined;
      const text =
        typeof content === "string"
          ? content
          : isRecord(first) && first.type === "text" && typeof first.text === "string"
            ? first.text
            : "";
      const taskId = /^<task-notification>\s*<task-id>([^<]+)<\/task-id>/u.exec(text)?.[1];
      replayedTaskId = taskId;
      if (taskId || origin?.kind === "task-notification") {
        const task = taskId ? (pending.get(taskId) ?? started.get(taskId)) : undefined;
        currentQuery =
          typeof record.openclaw_current_input_task === "boolean"
            ? record.openclaw_current_input_task
            : origin?.subkind === undefined && task?.current === true;
        if (taskId && task && currentQuery) {
          pending.set(taskId, task);
        }
      } else {
        currentQuery = true;
      }
      return currentQuery;
    }
    if (record.type !== "result") {
      return currentQuery || !["assistant", "stream_event", "user"].includes(String(record.type));
    }
    const taskNotification = origin?.kind === "task-notification";
    const originRunId = origin?.runId;
    const match =
      taskNotification && origin.subkind === undefined
        ? typeof originRunId === "string" || replayedTaskId !== undefined
          ? [...pending].find(([id, receipt]) =>
              typeof originRunId === "string"
                ? receipt.runId === originRunId
                : id === replayedTaskId,
            )
          : pending.entries().next().value
        : undefined;
    const accepted =
      !isClaudeSubagentRecord(record) &&
      (typeof record.openclaw_current_input_task === "boolean"
        ? record.openclaw_current_input_task
        : taskNotification
          ? match?.[1].current === true
          : currentQuery);
    if (!isClaudeSubagentRecord(record) && match && (accepted || !match[1].current)) {
      pending.delete(match[0]);
      started.delete(match[0]);
    }
    if (!isClaudeSubagentRecord(record)) {
      replayedTaskId = undefined;
      currentQuery = true;
    }
    return accepted;
  };
  return (record: Record<string, unknown>): boolean => {
    const accepted = admit(record);
    if (accepted && !isClaudeSubagentRecord(record)) {
      const event =
        record.type === "stream_event" && isRecord(record.event) ? record.event : undefined;
      const content =
        record.type === "assistant" &&
        isRecord(record.message) &&
        Array.isArray(record.message.content)
          ? record.message.content
          : event?.type === "content_block_start"
            ? [event.content_block]
            : [];
      for (const block of content) {
        if (
          isRecord(block) &&
          isClaudeToolUseBlockType(block.type) &&
          typeof block.id === "string" &&
          block.id.trim() &&
          typeof block.name === "string" &&
          block.name.trim()
        ) {
          parentTools.add(block.id.trim());
        }
      }
    }
    return accepted;
  };
}

export function readCliUsage(parsed: Record<string, unknown>): CliUsage | undefined {
  return (
    normalizeCliUsageRecord(isRecord(parsed.message) ? parsed.message.usage : undefined) ??
    normalizeCliUsageRecord(parsed.usage) ??
    normalizeCliUsageRecord(parsed.stats)
  );
}

export function collectCliText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => collectCliText(entry)).join("");
  }
  if (!isRecord(value)) {
    return "";
  }
  for (const field of ["response", "text", "result", "content"] as const) {
    if (typeof value[field] === "string") {
      return value[field];
    }
  }
  if (Array.isArray(value.content)) {
    return value.content.map((entry) => collectCliText(entry)).join("");
  }
  if (isRecord(value.message)) {
    return collectCliText(value.message);
  }
  return "";
}

export function unwrapNestedCliResultText(raw: string): string {
  let text = raw;
  for (let depth = 0; depth < 8; depth += 1) {
    const parsed = safeParseJsonRecord(text.trim());
    if (!parsed || parsed.type !== "result" || typeof parsed.result !== "string") {
      return text;
    }
    text = parsed.result;
  }
  return text;
}

export function collectExplicitCliErrorText(parsed: Record<string, unknown>): string {
  const subtype = typeof parsed.subtype === "string" ? parsed.subtype.trim() : "";
  const isResultError =
    parsed.is_error === true ||
    (parsed.type === "result" && (subtype.startsWith("error_") || parsed.status === "error"));
  if (isResultError) {
    const text =
      readClaudeResultErrorsText(parsed) ||
      collectCliText(parsed.result) ||
      collectCliText(parsed.message) ||
      collectCliText(parsed.content);
    if (text) {
      return unwrapCliErrorText(text);
    }
  }

  const nested = readNestedErrorMessage(parsed);
  if (nested) {
    return unwrapCliErrorText(nested);
  }
  if (isResultError) {
    return subtype ? `Claude CLI result subtype ${subtype}.` : "CLI result was marked as an error.";
  }

  if (parsed.type === "assistant") {
    const text = collectCliText(parsed.message);
    if (/^\s*API Error:/i.test(text)) {
      return unwrapCliErrorText(text);
    }
  }

  if (parsed.type === "error") {
    const text =
      collectCliText(parsed.message) ||
      collectCliText(parsed.content) ||
      collectCliText(parsed.result) ||
      collectCliText(parsed);
    return unwrapCliErrorText(text);
  }

  return "";
}

const CLI_TERMINAL_REASON_MAX_CHARS = 64;

function normalizeCliTerminalReason(raw: string): string {
  return truncateUtf16Safe(
    raw.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim(),
    CLI_TERMINAL_REASON_MAX_CHARS,
  );
}

export function describeClaudeTurnStop(
  failure: Omit<Extract<CliTerminalFailure, { reason: "turn_stopped" }>, "reason">,
): string {
  const stopReason = failure.stopReason ? `, stop_reason: ${failure.stopReason}` : "";
  return `Claude CLI ended the turn without a reply (terminal_reason: ${failure.terminalReason}${stopReason}).`;
}

const CLAUDE_TURN_STOP_REASONS = new Set([
  "hook_stopped",
  "stop_hook_prevented",
  "aborted_tools",
  "aborted_streaming",
  "budget_exhausted",
]);

export function readClaudeTerminalFailure(
  parsed: Record<string, unknown>,
): CliTerminalFailure | undefined {
  const subtype = typeof parsed.subtype === "string" ? parsed.subtype.trim() : "";
  const terminalReason =
    typeof parsed.terminal_reason === "string" ? parsed.terminal_reason.trim() : "";
  if (subtype !== "error_max_turns" && terminalReason !== "max_turns") {
    const stopTerminalReason =
      typeof parsed.terminal_reason === "string"
        ? normalizeCliTerminalReason(parsed.terminal_reason)
        : "";
    if (
      parsed.type !== "result" ||
      !CLAUDE_TURN_STOP_REASONS.has(stopTerminalReason) ||
      unwrapNestedCliResultText(collectCliText(parsed.result)).trim() ||
      collectExplicitCliErrorText(parsed)
    ) {
      return undefined;
    }
    const stopReason =
      typeof parsed.stop_reason === "string" ? normalizeCliTerminalReason(parsed.stop_reason) : "";
    return {
      reason: "turn_stopped",
      terminalReason: stopTerminalReason,
      ...(stopReason ? { stopReason } : {}),
    };
  }
  const errors = Array.isArray(parsed.errors) ? parsed.errors : [];
  for (const error of errors) {
    if (typeof error !== "string") {
      continue;
    }
    const match = error.match(/maximum number of turns\s*\((\d+)\)/i);
    if (match) {
      const limit = Number.parseInt(match[1] ?? "", 10);
      if (Number.isSafeInteger(limit) && limit > 0) {
        return {
          reason: "max_turns",
          limit,
        };
      }
    }
  }
  return { reason: "max_turns" };
}

function readClaudeResultErrorsText(parsed: Record<string, unknown>): string | undefined {
  if (!Array.isArray(parsed.errors)) {
    return undefined;
  }
  for (const error of parsed.errors) {
    const text = typeof error === "string" ? error.trim() : "";
    if (text && !text.startsWith("[ede_diagnostic]")) {
      return text;
    }
  }
  return undefined;
}

export function resolveCliTerminalErrorText(
  parsed: Record<string, unknown>,
  terminalFailure: CliTerminalFailure | undefined,
): string {
  const explicit = collectExplicitCliErrorText(parsed);
  if (explicit || !terminalFailure) {
    return explicit;
  }
  return terminalFailure.reason === "turn_stopped"
    ? describeClaudeTurnStop(terminalFailure)
    : "Reached maximum number of turns.";
}

export function pickCliSessionId(
  parsed: Record<string, unknown>,
  backend: CliBackendConfig,
): string | undefined {
  const fields = backend.sessionIdFields ?? [
    "session_id",
    "sessionId",
    "conversation_id",
    "conversationId",
  ];
  return readTrimmedStringAlias(parsed, fields);
}

export function isClaudeSubagentRecord(parsed: Record<string, unknown>): boolean {
  return parsed.parent_tool_use_id != null;
}

const HOUR_MS = 60 * 60 * 1000;
const CLAUDE_PLAN_WINDOW_MS = new Map<unknown, number>([
  ["five_hour", 5 * HOUR_MS],
  ["seven_day", 7 * 24 * HOUR_MS],
  ["seven_day_opus", 7 * 24 * HOUR_MS],
  ["seven_day_sonnet", 7 * 24 * HOUR_MS],
  ["seven_day_overage_included", 7 * 24 * HOUR_MS],
]);
const CLAUDE_PLAN_CLOCK_SKEW_MS = HOUR_MS;
const CLAUDE_SHARED_PLAN_WINDOWS = new Set<unknown>(["five_hour", "seven_day"]);
const CLAUDE_NOTICE_WINDOWS = new Map<string, readonly unknown[]>([
  ["5-hour", ["five_hour"]],
  ["session", ["five_hour"]],
  ["weekly", ["seven_day", "seven_day_sonnet"]],
  ["opus", ["seven_day_opus"]],
  ["sonnet", ["seven_day_sonnet"]],
  ["fable", ["seven_day_overage_included"]],
]);

export function readClaudePlanLimit(
  event: Record<string, unknown>,
  notice: string,
  nowMs = Date.now(),
): CliPlanLimit | undefined {
  const info = event.rate_limit_info;
  if (!isRecord(info) || info.status !== "rejected" || typeof info.resetsAt !== "number") {
    return undefined;
  }
  const windowMs = CLAUDE_PLAN_WINDOW_MS.get(info.rateLimitType);
  const noticeLabel = /\bhit your ([\w-]+) limit\b/i.exec(notice)?.[1]?.toLowerCase() ?? "";
  const noticeWindows = CLAUDE_NOTICE_WINDOWS.get(noticeLabel);
  if (
    windowMs === undefined ||
    noticeWindows?.includes(info.rateLimitType) === false ||
    info.errorCode != null ||
    info.limitScope != null ||
    info.isUsingOverage === true ||
    info.overageInUse === true ||
    info.overageStatus === "allowed" ||
    info.overageStatus === "allowed_warning"
  ) {
    return undefined;
  }
  const resetAtMs = info.resetsAt * 1000;
  if (resetAtMs <= nowMs || resetAtMs > nowMs + windowMs + CLAUDE_PLAN_CLOCK_SKEW_MS) {
    return undefined;
  }
  return CLAUDE_SHARED_PLAN_WINDOWS.has(info.rateLimitType)
    ? { resetAt: resetAtMs, cooldownScope: "all-models" }
    : { resetAt: resetAtMs };
}

export function isClaudeStopHookEligibleReason(reason: unknown): boolean {
  return reason === "end_turn" || reason === "stop_sequence" || reason === "pause_turn";
}

export function isClaudeStopHookNotification(parsed: Record<string, unknown>): boolean {
  return (
    parsed.type === "system" &&
    parsed.subtype === "notification" &&
    parsed.key === "stop-hook-error" &&
    !isClaudeSubagentRecord(parsed)
  );
}

export function isClaudeStopHookFeedbackRecord(parsed: Record<string, unknown>): boolean {
  const content = isRecord(parsed.message) ? parsed.message.content : undefined;
  const block = Array.isArray(content) && content.length === 1 ? content[0] : undefined;
  return (
    parsed.type === "user" &&
    parsed.isSynthetic === true &&
    parsed.isReplay !== true &&
    isRecord(block) &&
    block.type === "text" &&
    typeof block.text === "string" &&
    block.text.startsWith("Stop hook feedback:\n")
  );
}

const CLAUDE_FOREGROUND_AGENT_TOOL_NAMES = new Set(["Agent", "Task"]);

export function isClaudeForegroundAgentToolName(name: string): boolean {
  return CLAUDE_FOREGROUND_AGENT_TOOL_NAMES.has(name);
}

export function isClaudeToolUseBlockType(type: unknown): type is CliToolUseStartDelta["kind"] {
  return type === "tool_use" || type === "server_tool_use" || type === "mcp_tool_use";
}

export function claudeSnapshotEndsAtTool(content: unknown, callId: string): boolean {
  return (
    Array.isArray(content) &&
    content.findLast(
      (block: unknown) =>
        isRecord(block) && (block.id === callId || (block.type === "text" && block.text)),
    )?.id === callId
  );
}

export function isClaudeToolResultBlockType(type: unknown): boolean {
  return typeof type === "string" && (type === "tool_result" || type.endsWith("_tool_result"));
}

function messageHasToolResult(message: unknown): boolean {
  if (!isRecord(message) || !Array.isArray(message.content)) {
    return false;
  }
  return message.content.some(
    (block) => isRecord(block) && isClaudeToolResultBlockType(block.type),
  );
}

function isClaudeSemanticSubagentProgressRecord(parsed: Record<string, unknown>): boolean {
  if (
    parsed.type === "assistant" &&
    isRecord(parsed.message) &&
    Array.isArray(parsed.message.content) &&
    parsed.message.content.length > 0
  ) {
    return true;
  }
  if (parsed.type === "user" && messageHasToolResult(parsed.message)) {
    return true;
  }
  if (parsed.type !== "stream_event" || !isRecord(parsed.event)) {
    return false;
  }
  const event = parsed.event;
  if (event.type !== "content_block_start" || !isRecord(event.content_block)) {
    return false;
  }
  const blockType = event.content_block.type;
  return isClaudeToolUseBlockType(blockType) || isClaudeToolResultBlockType(blockType);
}

export function readClaudeAttributedSubagentProgressId(
  parsed: Record<string, unknown>,
): string | undefined {
  if (typeof parsed.parent_tool_use_id !== "string") {
    return undefined;
  }
  const parentToolUseId = parsed.parent_tool_use_id.trim();
  if (!parentToolUseId || !isClaudeSemanticSubagentProgressRecord(parsed)) {
    return undefined;
  }
  return parentToolUseId;
}

export function pickCliResumeCheckpointId(
  params: Omit<Parameters<typeof parseClaudeCliJsonlResult>[0], "sessionId" | "usage">,
): string | undefined {
  if (
    !isClaudeStreamJsonDialect(params) ||
    params.parsed.type !== "assistant" ||
    isClaudeSubagentRecord(params.parsed)
  ) {
    return undefined;
  }
  const checkpointId = typeof params.parsed.uuid === "string" ? params.parsed.uuid.trim() : "";
  return checkpointId || undefined;
}

export function parseClaudeCliJsonlResult(params: {
  backend: CliBackendConfig;
  providerId: string;
  parsed: Record<string, unknown>;
  sessionId?: string;
  usage?: CliUsage;
}): CliOutput | null {
  if (!supportsCliJsonlToolEvents(params) || params.parsed.type !== "result") {
    return null;
  }
  const terminalFailure = isClaudeStreamJsonDialect(params)
    ? readClaudeTerminalFailure(params.parsed)
    : undefined;
  const errorText = resolveCliTerminalErrorText(params.parsed, terminalFailure);
  let text = "";
  if (!errorText) {
    if (typeof params.parsed.result !== "string") {
      return null;
    }
    text = unwrapNestedCliResultText(params.parsed.result).trimEnd();
  }
  const childReceipt = isClaudeStreamJsonDialect(params)
    ? params.parsed.openclaw_child_runs
    : undefined;
  return {
    text,
    sessionId: params.sessionId,
    usage: params.usage,
    ...(isRecord(childReceipt) && Array.isArray(childReceipt.runs)
      ? {
          childRuns: {
            nativeSessionId:
              typeof childReceipt.session_id === "string" ? childReceipt.session_id : undefined,
            runs: childReceipt.runs
              .slice(0, 129)
              .map((run: unknown): [string, string] | null =>
                Array.isArray(run) &&
                run.length === 2 &&
                typeof run[0] === "string" &&
                typeof run[1] === "string" &&
                /^[a-zA-Z0-9_-]{1,128}$/.test(run[0]) &&
                /^[a-zA-Z0-9_-]{1,128}$/.test(run[1])
                  ? [run[0], run[1]]
                  : null,
              ),
          },
        }
      : {}),
    ...(errorText ? { errorText, ...(terminalFailure ? { terminalFailure } : {}) } : {}),
  };
}

export function preferStreamedClaudeTextOverResult(params: {
  streamedText: string;
  finalMessageText: string;
  resultText: string;
}): boolean {
  return (
    Boolean(params.resultText) &&
    params.streamedText !== params.resultText &&
    params.finalMessageText === params.resultText
  );
}

export function missingMessageBoundarySeparator(previousText: string, nextDelta: string): string {
  if (!previousText) {
    return "";
  }
  const trailing = previousText.slice(-2).match(/\n*$/u)?.[0].length ?? 0;
  const leading = nextDelta.slice(0, 2).match(/^\n*/u)?.[0].length ?? 0;
  return "\n".repeat(Math.max(0, 2 - trailing - leading));
}

export function parseClaudeCliStreamingDelta(
  params: Parameters<typeof pickCliResumeCheckpointId>[0] & { previousText: string },
): string | null {
  if (!supportsCliJsonlToolEvents(params)) {
    return null;
  }
  if (params.parsed.type === "stream_event" && isRecord(params.parsed.event)) {
    const event = params.parsed.event;
    if (event.type !== "content_block_delta" || !isRecord(event.delta)) {
      return null;
    }
    const delta = event.delta;
    return delta.type === "text_delta" && typeof delta.text === "string" && delta.text
      ? delta.text
      : null;
  }
  if (
    !isClaudeStreamJsonDialect(params) ||
    params.parsed.type !== "assistant" ||
    isClaudeSubagentRecord(params.parsed) ||
    !isRecord(params.parsed.message) ||
    params.parsed.message.stop_reason !== null
  ) {
    return null;
  }
  const content = Array.isArray(params.parsed.message.content) ? params.parsed.message.content : [];
  const snapshot = content
    .map((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : "",
    )
    .join("");
  return snapshot.startsWith(params.previousText)
    ? snapshot.slice(params.previousText.length) || null
    : null;
}

const GEMINI_CLI_ERROR_EVENT_FALLBACK = "Gemini CLI emitted an error event.";
const GEMINI_CLI_RESULT_ERROR_FALLBACK = "Gemini CLI result status was error.";

function isFallbackGeminiCliStreamJsonError(errorText: string): boolean {
  return (
    errorText === GEMINI_CLI_ERROR_EVENT_FALLBACK || errorText === GEMINI_CLI_RESULT_ERROR_FALLBACK
  );
}

export function preferGeminiCliStreamJsonError(current: string | undefined, next: string): string {
  if (!current) {
    return next;
  }
  if (isFallbackGeminiCliStreamJsonError(current) && !isFallbackGeminiCliStreamJsonError(next)) {
    return next;
  }
  return current;
}

export function readGeminiCliStreamJsonError(parsed: Record<string, unknown>): string | undefined {
  if (parsed.type === "error" && parsed.severity === "error") {
    return collectExplicitCliErrorText(parsed) || GEMINI_CLI_ERROR_EVENT_FALLBACK;
  }
  if (parsed.type === "result" && parsed.status === "error") {
    return collectExplicitCliErrorText(parsed) || GEMINI_CLI_RESULT_ERROR_FALLBACK;
  }
  return undefined;
}
