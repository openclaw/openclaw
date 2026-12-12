import { extractBalancedJsonFragments, safeParseJsonRecord } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { CliBackendConfig } from "../plugins/cli-backend.types.js";
import { readTrimmedStringAlias } from "../utils/string-readers.js";
import type {
  CliOutput,
  CliTerminalFailure,
  CliToolUseStartDelta,
  CliUsage,
} from "./cli-output-contracts.js";
import { normalizeUsage, type UsageLike } from "./usage.js";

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
  // Some CLIs prefix JSON with banners/logs; balanced scanning recovers structured records.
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

function readNestedErrorMessage(parsed: Record<string, unknown>): string | undefined {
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
    cacheRead: usage.cacheRead || undefined,
    cacheWrite: usage.cacheWrite || undefined,
    cacheWrite1h: usage.cacheWrite1h || undefined,
    total: usage.total || undefined,
  };
  return Object.values(cliUsage).some((value) => (value ?? 0) > 0) ? cliUsage : undefined;
}

export function readCliUsage(parsed: Record<string, unknown>): CliUsage | undefined {
  return (
    normalizeCliUsageRecord(isRecord(parsed.message) ? parsed.message.usage : undefined) ??
    normalizeCliUsageRecord(parsed.usage) ??
    normalizeCliUsageRecord(parsed.stats)
  );
}

function collectCliText(value: unknown): string {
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

function unwrapNestedCliResultText(raw: string): string {
  let text = raw;
  for (let depth = 0; depth < 8; depth += 1) {
    const parsed = safeParseJsonRecord(text.trim());
    if (!parsed || parsed.type !== "result" || typeof parsed.result !== "string") {
      return text;
    }
    // Claude can wrap a result payload inside repeated JSON-string result envelopes.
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

// The reason is a backend-controlled string repeated into operator- and
// model-visible text, so collapse whitespace and control characters before it
// can break that text apart, then bound its length.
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

// Reasons the CLI reports when it ended the turn on purpose after work may
// already have run: a hook or an abort cut the turn short, or a budget ran
// out. Replaying one of these on another model would re-run its tool effects.
// Other reasons keep the existing retryable provider/setup path.
const CLAUDE_TURN_STOP_REASONS = new Set([
  "hook_stopped",
  "stop_hook_prevented",
  "aborted_tools",
  "aborted_streaming",
  "budget_exhausted",
]);

function readClaudeTerminalFailure(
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
    // Only a reply-less result counts: a turn that still delivered text is a
    // normal answer. A backgrounded turn continues and reports later, and a
    // result that already carries an explicit CLI error keeps that error's own
    // classification (an API failure must stay failover-able, not terminal).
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
    // Both fields reach operator- and model-visible failure text, so cap the
    // CLI-controlled strings here rather than injecting unbounded backend text.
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

// Claude Code error results carry the user-facing failure in `errors[]`;
// `[ede_diagnostic] ...` entries are CLI-internal telemetry that the CLI hides
// from its own UI, so they never become the operator-visible error.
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

function resolveCliTerminalErrorText(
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

// Claude Code forwards subagent (Agent tool) traffic with `parent_tool_use_id`
// set to the spawning tool call; only records with a null/absent parent belong
// to the parent conversation. Subagent output reaches the parent through the
// Agent tool result, so parent-lane consumers must skip these records.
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
const CLAUDE_NOTICE_WINDOWS = new Map<string, readonly unknown[]>([
  ["5-hour", ["five_hour"]],
  ["session", ["five_hour"]],
  ["weekly", ["seven_day", "seven_day_sonnet"]],
  ["opus", ["seven_day_opus"]],
  ["sonnet", ["seven_day_sonnet"]],
  ["fable", ["seven_day_overage_included"]],
]);

export function readClaudePlanLimitResetAt(
  event: Record<string, unknown>,
  notice: string,
  nowMs = Date.now(),
): number | undefined {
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
  return resetAtMs > nowMs && resetAtMs <= nowMs + windowMs + CLAUDE_PLAN_CLOCK_SKEW_MS
    ? resetAtMs
    : undefined;
}

// A pause can reach the Stop hook without completing the turn. None of these
// reasons is a rejection unless the hook supplies blocking feedback.
export function isClaudeStopHookEligibleReason(reason: unknown): boolean {
  return reason === "end_turn" || reason === "stop_sequence" || reason === "pause_turn";
}

// Claude sends this notification after a Stop hook warns or blocks; it ends the reply
// segment but does not say the reply was refused.
export function isClaudeStopHookNotification(parsed: Record<string, unknown>): boolean {
  return (
    parsed.type === "system" &&
    parsed.subtype === "notification" &&
    parsed.key === "stop-hook-error" &&
    !isClaudeSubagentRecord(parsed)
  );
}

// Synthetic input also carries unrelated harness nudges; replayed stdin can quote feedback.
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

/** A snapshot may introduce text after the call. Its wire offset then belongs to that later text. */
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

/** Parent id of a semantic subagent record. Partial deltas and system chatter stay out. */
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

export function parseCliJson(
  raw: string,
  backend: CliBackendConfig,
  providerId?: string,
): CliOutput | null {
  const parsedRecords = decodeCliRecords(raw);
  const claudeDialect = isClaudeStreamJsonDialect({ backend, providerId: providerId ?? "" });
  const unwrapResultText = Boolean(providerId && isClaudeCliProvider(providerId));
  let sessionId: string | undefined;
  let usage: CliUsage | undefined;
  let text = "";
  let sawStructuredOutput = false;
  for (const parsed of parsedRecords) {
    sessionId = pickCliSessionId(parsed, backend) ?? sessionId;
    usage = readCliUsage(parsed) ?? usage;
    const terminalFailure = claudeDialect ? readClaudeTerminalFailure(parsed) : undefined;
    if (terminalFailure && !(terminalFailure.reason === "turn_stopped" && text.trim())) {
      return {
        text: "",
        sessionId,
        usage,
        errorText: resolveCliTerminalErrorText(parsed, terminalFailure),
        terminalFailure,
      };
    }
    const subtype = typeof parsed.subtype === "string" ? parsed.subtype.trim() : "";
    const shouldClassifyError =
      parsed.is_error === true ||
      parsed.type === "error" ||
      (parsed.type === "result" &&
        (subtype.startsWith("error_") ||
          parsed.status === "error" ||
          (typeof parsed.error === "string"
            ? Boolean(parsed.error.trim())
            : isRecord(parsed.error) && Boolean(readNestedErrorMessage(parsed.error)))));
    const errorText = shouldClassifyError ? collectExplicitCliErrorText(parsed) : "";
    if (errorText) {
      return { text: "", sessionId, usage, errorText };
    }
    const nextText =
      collectCliText(parsed.message) ||
      collectCliText(parsed.content) ||
      collectCliText(parsed.result) ||
      collectCliText(parsed.response) ||
      collectCliText(parsed);
    const trimmedText = (
      unwrapResultText && (!Object.hasOwn(parsed, "type") || parsed.type === "result")
        ? unwrapNestedCliResultText(nextText)
        : nextText
    ).trim();
    if (trimmedText) {
      text = trimmedText;
      sawStructuredOutput = true;
      continue;
    }
    if (sessionId || usage) {
      sawStructuredOutput = true;
    }
  }

  if (!text && !sawStructuredOutput) {
    return null;
  }
  return { text, sessionId, usage };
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
    // Tool-only turns may have an empty result and still carry continuity and usage.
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

// A tool-split turn streams pre-tool answer text the terminal result envelope
// omits (it carries only the final message). Prefer the fuller streamed text so
// final delivery cannot erase already-streamed content. The result
// must match the complete final streamed message: a bare suffix match inside a
// single divergent message defers to the authoritative result envelope.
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

// Assistant-message boundaries join with one blank line; add only the missing
// newlines so messages that already end or start with breaks are not
// double-spaced.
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
    // `--include-partial-messages` marks cumulative assistant snapshots with an explicit null.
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
  // The delivery lane is append-only. Emit only cumulative suffixes and let
  // a divergent revision defer to the terminal result instead of duplicating text.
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
