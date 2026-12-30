import { StringDecoder } from "node:string_decoder";
import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import { prepareAgentRunTerminalReply } from "../agents/agent-run-terminal-reply.js";
import { parseReplyDirectives } from "../auto-reply/reply/reply-directives.js";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { beginLifecycleWriteCustody } from "../infra/lifecycle-write-custody.js";
import { resolveShellCommandLaunch } from "../infra/node-shell.js";
import { resolveCurrentOpenClawCliInvocation } from "../infra/openclaw-cli-invocation.js";
import type { CommandOutputStream } from "../process/exec-output.js";
import { hasCommandProcessCleanupError, type SpawnResult } from "../process/exec-result.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { isScheduledBackupCommand } from "./backup-command.js";
import {
  buildCronCommandSummary,
  isCronCommandActionCriticalLine,
} from "./command-output-summary.js";
import { hasMarkdownTableBlock, normalizeCronCompletionText } from "./completion-status.js";
import type { CronRunDiagnostics, CronRunOutcome, CronRunStatus, CronJob } from "./types.js";

const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60_000;
const EFFECTIVELY_UNBOUNDED_TIMEOUT_MS = 2_147_483_647;
const MAX_WHOLE_DOCUMENT_CLASSIFY_BYTES = 256 * 1024;
const MAX_CLASSIFY_BLOCK_BYTES = 64 * 1024;
const MAX_STREAMING_LINE_CHARS = 8 * 1024;
const MAX_LINK_REFERENCE_DEFS = 64;
const MAX_LINK_REFERENCE_BYTES = 16 * 1024;
const MAX_PENDING_REF_BLOCKS = 64;
const MAX_PENDING_REF_BYTES = 128 * 1024;
const MAX_CONSERVATIVE_REF_LABELS = 256;
const BLOCKQUOTE_PREFIX_RE = /^(?: {0,3}> ?)*/u;
const CONTAINER_PREFIX_RE = /^(?: {0,3}> ?| {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+)*/u;
const LIST_CONTAINER_MARKER_RE = /(?:^|[ \t>])(?:[-*+]|\d{1,9}[.)])[ \t]+/u;
const OPENING_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const GFM_TABLE_DELIMITER_RE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/u;
const LINK_REF_DEF_START_RE = /^ {0,3}\[[^\]\n]{1,999}\]:/u;
const LINK_REF_DEF_CLOSING_RE = /^ {0,3}[^\n]*\]:(?:\s|$)/u;
const LINK_REF_TITLE_LINE_RE = /^ {0,3}(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))\s*$/u;
const COMMONMARK_LABEL_RE = /\[((?:\\[\s\S]|[^[\]\\]){1,999})\]/gu;

function buildConservativeRefInput(
  linkRefDefs: readonly string[],
  text: string,
): string | undefined {
  const seen = new Set<string>();
  const syntheticDefs: string[] = [];
  for (const match of text.matchAll(COMMONMARK_LABEL_RE)) {
    const normalized = (match[1] ?? "").trim().replace(/\s+/gu, " ");
    if (!normalized) {
      continue;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    if (syntheticDefs.length >= MAX_CONSERVATIVE_REF_LABELS) {
      return undefined;
    }
    syntheticDefs.push(`[${normalized}]: javascript:void(0)`);
  }
  if (syntheticDefs.length === 0) {
    return linkRefDefs.length > 0 ? `${linkRefDefs.join("\n")}\n\n${text}` : text;
  }
  const defs = linkRefDefs.length > 0 ? [...linkRefDefs, ...syntheticDefs] : syntheticDefs;
  return `${defs.join("\n")}\n\n${text}`;
}

function hasMeaningfulStreamOutput(stream: string): boolean {
  const preparedStream = prepareAgentRunTerminalReply({ rawText: stream });
  if (preparedStream.terminalReply.disposition === "silent") {
    return false;
  }
  const parsed = parseReplyDirectives(preparedStream.text);
  return (
    (parsed.mediaUrls?.length ?? 0) > 0 || normalizeCronCompletionText(parsed.text) !== undefined
  );
}

type OpenFenceState = {
  openLine: string;
  containerPrefix: string;
  hasListPrefix: boolean;
  char: "`" | "~";
  length: number;
};

function matchOpeningFence(line: string): OpenFenceState | undefined {
  const prefixMatch = CONTAINER_PREFIX_RE.exec(line);
  const containerPrefix = prefixMatch?.[0] ?? "";
  const rest = line.slice(containerPrefix.length);
  const fenceMatch = OPENING_FENCE_RE.exec(rest);
  if (!fenceMatch) {
    return undefined;
  }
  const marker = fenceMatch[1] ?? "";
  const info = fenceMatch[2] ?? "";
  const char = marker[0] === "~" ? "~" : "`";
  if (char === "`" && info.includes("`")) {
    return undefined;
  }
  return {
    openLine: line,
    containerPrefix,
    hasListPrefix: LIST_CONTAINER_MARKER_RE.test(containerPrefix),
    char,
    length: marker.length,
  };
}

function isClosingFence(line: string, fence: OpenFenceState): boolean {
  const rest = line.startsWith(fence.containerPrefix)
    ? line.slice(fence.containerPrefix.length)
    : line;
  const trimmed = rest.replace(/^ {0,3}/u, "");
  let count = 0;
  while (count < trimmed.length && trimmed[count] === fence.char) {
    count += 1;
  }
  return count >= fence.length && trimmed.slice(count).trim() === "";
}

function stripBlockquotePrefix(line: string): { prefix: string; rest: string } {
  const match = BLOCKQUOTE_PREFIX_RE.exec(line);
  const prefix = match?.[0] ?? "";
  return { prefix, rest: line.slice(prefix.length) };
}

function findActiveTablePrefix(lines: readonly string[]): [string, string] | undefined {
  for (let i = lines.length - 1; i >= 1; i -= 1) {
    const candidateLine = lines[i] ?? "";
    const candidate = stripBlockquotePrefix(candidateLine);
    if (
      !candidate.rest.includes("|") ||
      !candidate.rest.includes("-") ||
      !GFM_TABLE_DELIMITER_RE.test(candidate.rest)
    ) {
      continue;
    }
    const headerLine = lines[i - 1] ?? "";
    const header = stripBlockquotePrefix(headerLine);
    if (header.prefix !== candidate.prefix || !header.rest.includes("|")) {
      continue;
    }
    let allFollowingRowsMatch = true;
    for (let j = i + 1; j < lines.length; j += 1) {
      const row = stripBlockquotePrefix(lines[j] ?? "");
      if (row.prefix !== candidate.prefix || !row.rest.includes("|")) {
        allFollowingRowsMatch = false;
        break;
      }
    }
    if (!allFollowingRowsMatch) {
      continue;
    }
    if (hasMarkdownTableBlock(`${headerLine}\n${candidateLine}`)) {
      return [headerLine, candidateLine];
    }
  }
  return undefined;
}

type StreamClassifierState = {
  sawBytes: boolean;
  meaningful: boolean;
  decoder: StringDecoder;
  pendingLine: string;
  wholeDocMode: boolean;
  wholeDocLines: string[];
  wholeDocBytes: number;
  wholeDocPendingBlankLine: boolean;
  blockLines: string[];
  blockBytes: number;
  openFence: OpenFenceState | undefined;
  sawBlankLineInFence: boolean;
  linkRefDefs: string[];
  linkRefDefSet: Set<string>;
  linkRefBytes: number;
  linkRefContextLost: boolean;
  discardingLongLinkRefLine: boolean;
  pendingRefBlocks: string[];
  pendingRefBlockSet: Set<string>;
  pendingRefBytes: number;
};

function createStreamClassifierState(): StreamClassifierState {
  return {
    sawBytes: false,
    meaningful: false,
    decoder: new StringDecoder("utf8"),
    pendingLine: "",
    wholeDocMode: true,
    wholeDocLines: [],
    wholeDocBytes: 0,
    wholeDocPendingBlankLine: false,
    blockLines: [],
    blockBytes: 0,
    openFence: undefined,
    sawBlankLineInFence: false,
    linkRefDefs: [],
    linkRefDefSet: new Set(),
    linkRefBytes: 0,
    linkRefContextLost: false,
    discardingLongLinkRefLine: false,
    pendingRefBlocks: [],
    pendingRefBlockSet: new Set(),
    pendingRefBytes: 0,
  };
}

function createCronCommandOutputClassifier() {
  const states: Record<CommandOutputStream, StreamClassifierState> = {
    stdout: createStreamClassifierState(),
    stderr: createStreamClassifierState(),
  };

  const appendLinkRefDef = (state: StreamClassifierState, def: string) => {
    if (state.linkRefDefSet.has(def)) {
      return;
    }
    if (
      state.linkRefDefs.length >= MAX_LINK_REFERENCE_DEFS ||
      state.linkRefBytes + def.length > MAX_LINK_REFERENCE_BYTES
    ) {
      state.linkRefContextLost = true;
      return;
    }
    state.linkRefDefs.push(def);
    state.linkRefDefSet.add(def);
    state.linkRefBytes += def.length;
  };

  const rememberLinkRefDefs = (state: StreamClassifierState, lines: readonly string[]) => {
    if (state.linkRefContextLost && state.linkRefDefs.length >= MAX_LINK_REFERENCE_DEFS) {
      return;
    }
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i] ?? "";
      const line = stripBlockquotePrefix(rawLine).rest;
      const match = LINK_REF_DEF_START_RE.exec(line);
      if (!match) {
        if (LINK_REF_DEF_CLOSING_RE.test(line)) {
          state.linkRefContextLost = true;
        }
        continue;
      }
      const defLines = [line];
      const afterColon = line.slice(match[0].length).trim();
      if (!afterColon && i + 1 < lines.length) {
        const destLine = stripBlockquotePrefix(lines[i + 1] ?? "").rest;
        if (destLine.trim() !== "" && !LINK_REF_DEF_START_RE.test(destLine)) {
          defLines.push(destLine);
          i += 1;
        }
      }
      if (i + 1 < lines.length) {
        const titleLine = stripBlockquotePrefix(lines[i + 1] ?? "").rest;
        if (LINK_REF_TITLE_LINE_RE.test(titleLine)) {
          defLines.push(titleLine);
          i += 1;
        }
      }
      appendLinkRefDef(state, defLines.join("\n"));
      if (state.linkRefContextLost && state.linkRefDefs.length >= MAX_LINK_REFERENCE_DEFS) {
        return;
      }
    }
  };

  const hasMeaningfulBlock = (state: StreamClassifierState, lines: readonly string[]): boolean => {
    const text = lines.join("\n");
    if (!text.trim()) {
      return false;
    }
    const input =
      state.linkRefDefs.length > 0 && text.includes("[")
        ? `${state.linkRefDefs.join("\n")}\n\n${text}`
        : text;
    return hasMeaningfulStreamOutput(input);
  };

  const recordMeaningfulOrPendingBlock = (
    state: StreamClassifierState,
    lines: readonly string[],
    allowPendingRef: boolean,
  ) => {
    if (!allowPendingRef) {
      state.meaningful = true;
      return;
    }
    const text = lines.join("\n");
    if (!text.includes("[") || !text.includes("]")) {
      state.meaningful = true;
      return;
    }
    rememberLinkRefDefs(state, lines);
    const conservativeInput = buildConservativeRefInput(state.linkRefDefs, text);
    if (conservativeInput !== undefined && hasMeaningfulStreamOutput(conservativeInput)) {
      state.meaningful = true;
      return;
    }
    if (state.pendingRefBlockSet.has(text)) {
      return;
    }
    if (
      state.pendingRefBlocks.length < MAX_PENDING_REF_BLOCKS &&
      state.pendingRefBytes + text.length <= MAX_PENDING_REF_BYTES
    ) {
      state.pendingRefBlocks.push(text);
      state.pendingRefBlockSet.add(text);
      state.pendingRefBytes += text.length;
      return;
    }
    state.linkRefContextLost = true;
  };

  const flushBlock = (state: StreamClassifierState) => {
    if (state.blockLines.length === 0 || state.meaningful) {
      state.blockLines = [];
      state.blockBytes = 0;
      state.openFence = undefined;
      state.sawBlankLineInFence = false;
      return;
    }
    if (hasMeaningfulBlock(state, state.blockLines)) {
      recordMeaningfulOrPendingBlock(state, state.blockLines, !state.openFence);
    } else if (!state.openFence) {
      rememberLinkRefDefs(state, state.blockLines);
    }
    state.blockLines = [];
    state.blockBytes = 0;
    state.openFence = undefined;
    state.sawBlankLineInFence = false;
  };

  const compactBlockIfNeeded = (state: StreamClassifierState) => {
    if (state.meaningful || state.blockBytes <= MAX_CLASSIFY_BLOCK_BYTES) {
      return;
    }
    if (state.openFence) {
      if (state.blockLines.length <= 1) {
        return;
      }
      const closePrefix = state.openFence.hasListPrefix
        ? " ".repeat(state.openFence.containerPrefix.length)
        : state.openFence.containerPrefix;
      const closeLine = `${closePrefix}${state.openFence.char.repeat(state.openFence.length)}`;
      if (hasMeaningfulBlock(state, [...state.blockLines, closeLine])) {
        state.meaningful = true;
        state.blockLines = [];
        state.blockBytes = 0;
        return;
      }
      state.blockLines = [state.openFence.openLine];
      state.blockBytes = state.openFence.openLine.length + 1;
      return;
    }
    if (state.blockLines.length <= 2) {
      return;
    }
    const prefix = state.blockLines.slice(0, -2);
    const tail = state.blockLines.slice(-2);
    const tablePrefix = findActiveTablePrefix(prefix);
    if (hasMeaningfulBlock(state, prefix)) {
      recordMeaningfulOrPendingBlock(state, prefix, true);
      if (state.meaningful) {
        state.blockLines = [];
        state.blockBytes = 0;
        return;
      }
    } else {
      rememberLinkRefDefs(state, prefix);
    }
    const nextLines = tablePrefix ? [...tablePrefix, ...tail] : tail;
    state.blockLines = nextLines;
    state.blockBytes = nextLines.reduce((sum, entry) => sum + entry.length + 1, 0);
  };

  const pushStreamingLine = (state: StreamClassifierState, line: string) => {
    if (state.meaningful) {
      return;
    }
    if (line.trim() === "") {
      if (state.openFence) {
        state.sawBlankLineInFence = true;
        return;
      }
      flushBlock(state);
      return;
    }
    if (state.openFence) {
      if (
        state.sawBlankLineInFence &&
        state.openFence.hasListPrefix &&
        !/^\s/u.test(line) &&
        !isClosingFence(line, state.openFence)
      ) {
        flushBlock(state);
      } else {
        state.blockLines.push(line);
        state.blockBytes += line.length + 1;
        if (isClosingFence(line, state.openFence)) {
          flushBlock(state);
          return;
        }
        compactBlockIfNeeded(state);
        return;
      }
    }
    const fence = matchOpeningFence(line);
    if (fence) {
      state.openFence = fence;
      state.sawBlankLineInFence = false;
    }
    state.blockLines.push(line);
    state.blockBytes += line.length + 1;
    compactBlockIfNeeded(state);
  };

  const transitionToStreaming = (state: StreamClassifierState) => {
    const buffered = state.wholeDocLines;
    const hadPendingBlank = state.wholeDocPendingBlankLine;
    state.wholeDocMode = false;
    state.wholeDocLines = [];
    state.wholeDocBytes = 0;
    state.wholeDocPendingBlankLine = false;
    for (const bufferedLine of buffered) {
      pushStreamingLine(state, bufferedLine);
      if (state.meaningful) {
        return;
      }
    }
    if (hadPendingBlank) {
      pushStreamingLine(state, "");
    }
  };

  const pushCompleteLine = (state: StreamClassifierState, line: string) => {
    if (state.meaningful) {
      return;
    }
    if (state.wholeDocMode) {
      if (line.trim() === "") {
        if (state.wholeDocLines.length > 0) {
          state.wholeDocPendingBlankLine = true;
        }
        return;
      }
      const blankBytes = state.wholeDocPendingBlankLine ? 1 : 0;
      const nextBytes = state.wholeDocBytes + blankBytes + line.length + 1;
      if (nextBytes <= MAX_WHOLE_DOCUMENT_CLASSIFY_BYTES) {
        if (state.wholeDocPendingBlankLine) {
          state.wholeDocLines.push("");
          state.wholeDocPendingBlankLine = false;
        }
        state.wholeDocLines.push(line);
        state.wholeDocBytes = nextBytes;
        return;
      }
      transitionToStreaming(state);
      if (state.meaningful) {
        return;
      }
    }
    pushStreamingLine(state, line);
  };

  const consumeText = (state: StreamClassifierState, text: string) => {
    if (!text || state.meaningful) {
      return;
    }
    const combined = state.pendingLine + text;
    const lines = combined.split(/\r?\n/);
    const trailing = lines.pop() ?? "";
    if (state.discardingLongLinkRefLine) {
      if (lines.length === 0) {
        state.pendingLine = "";
        return;
      }
      lines.shift();
      state.discardingLongLinkRefLine = false;
    }
    for (const line of lines) {
      pushCompleteLine(state, line);
      if (state.meaningful) {
        state.pendingLine = "";
        return;
      }
    }
    if (trailing.trim() === "") {
      state.pendingLine = trailing.length > 64 ? "    " : trailing;
      return;
    }
    if (
      state.wholeDocMode &&
      state.wholeDocBytes + trailing.length <= MAX_WHOLE_DOCUMENT_CLASSIFY_BYTES
    ) {
      state.pendingLine = trailing;
      return;
    }
    if (state.wholeDocMode) {
      transitionToStreaming(state);
      if (state.meaningful) {
        state.pendingLine = "";
        return;
      }
    }
    let pending = trailing;
    while (pending.length > MAX_STREAMING_LINE_CHARS) {
      if (LINK_REF_DEF_START_RE.test(stripBlockquotePrefix(pending).rest)) {
        state.linkRefContextLost = true;
        state.discardingLongLinkRefLine = true;
        state.pendingLine = "";
        return;
      }
      const window = pending.slice(0, MAX_STREAMING_LINE_CHARS);
      const lastWhitespace = window.search(/\s\S*$/u);
      if (lastWhitespace < 0) {
        state.meaningful = true;
        state.pendingLine = "";
        return;
      }
      const segment = window.slice(0, lastWhitespace);
      if (segment.trim() !== "") {
        pushStreamingLine(state, segment);
        if (state.meaningful) {
          state.pendingLine = "";
          return;
        }
      }
      pending = pending.slice(lastWhitespace + 1).trimStart();
    }
    state.pendingLine = pending;
  };

  const onOutputChunk = (chunk: Buffer, stream: CommandOutputStream): void => {
    if (chunk.byteLength === 0) {
      return;
    }
    const state = states[stream];
    state.sawBytes = true;
    if (state.meaningful) {
      return;
    }
    consumeText(state, state.decoder.write(chunk));
  };

  const hasMeaningfulOutput = (stream: CommandOutputStream): boolean | undefined => {
    const state = states[stream];
    if (!state.sawBytes) {
      return undefined;
    }
    if (state.meaningful) {
      return true;
    }
    const decodedEnd = state.decoder.end();
    if (decodedEnd) {
      consumeText(state, decodedEnd);
    }
    if (!state.meaningful && state.pendingLine.trim() !== "") {
      pushCompleteLine(state, state.pendingLine);
    }
    state.pendingLine = "";
    if (state.meaningful) {
      return true;
    }
    if (state.wholeDocMode) {
      const wholeDoc = state.wholeDocLines.join("\n");
      state.wholeDocLines = [];
      state.wholeDocBytes = 0;
      state.meaningful = hasMeaningfulStreamOutput(wholeDoc);
      return state.meaningful;
    }
    flushBlock(state);
    if (state.meaningful) {
      return true;
    }
    for (const pendingBlock of state.pendingRefBlocks) {
      const input = state.linkRefContextLost
        ? buildConservativeRefInput(state.linkRefDefs, pendingBlock)
        : state.linkRefDefs.length > 0
          ? `${state.linkRefDefs.join("\n")}\n\n${pendingBlock}`
          : pendingBlock;
      if (input !== undefined && hasMeaningfulStreamOutput(input)) {
        state.meaningful = true;
        return true;
      }
    }
    return false;
  };

  return { onOutputChunk, hasMeaningfulOutput };
}

function secondsToMs(value: number | undefined): number | undefined {
  if (typeof value !== "number") {
    return undefined;
  }
  if (value <= 0) {
    return EFFECTIVELY_UNBOUNDED_TIMEOUT_MS;
  }
  return finiteSecondsToTimerSafeMilliseconds(value) ?? undefined;
}

function formatCommand(argv: string[]): string {
  return argv.map((arg) => JSON.stringify(arg)).join(" ");
}

function commandErrorMessage(params: {
  code: number | null;
  signal: NodeJS.Signals | null;
  termination: string;
}): string {
  if (params.termination === "timeout") {
    return "command timed out";
  }
  if (params.termination === "no-output-timeout") {
    return "command produced no output before noOutputTimeoutSeconds";
  }
  if (params.termination === "signal") {
    return params.signal ? `command stopped by signal ${params.signal}` : "command stopped";
  }
  if (typeof params.code === "number") {
    return `command exited with code ${params.code}`;
  }
  return "command failed";
}

function buildDiagnostics(params: {
  command: string;
  status: CronRunStatus;
  summary?: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  stdoutTruncatedBytes?: number;
  stderrTruncatedBytes?: number;
  cleanupError?: string;
  nowMs: () => number;
}): CronRunDiagnostics {
  const truncated =
    Boolean(params.stdoutTruncatedBytes && params.stdoutTruncatedBytes > 0) ||
    Boolean(params.stderrTruncatedBytes && params.stderrTruncatedBytes > 0);
  return {
    ...(params.summary ? { summary: params.summary } : {}),
    entries: [
      {
        ts: params.nowMs(),
        source: "exec",
        severity: params.status === "ok" ? "info" : "error",
        message: params.summary
          ? `command ${params.status}: ${params.command}`
          : `command ${params.status} with no output: ${params.command}`,
        exitCode: params.code,
        truncated,
        ...(params.signal ? { toolName: `signal:${params.signal}` } : {}),
      },
      ...(params.cleanupError
        ? [
            {
              ts: params.nowMs(),
              source: "exec" as const,
              severity: "error" as const,
              message: `${params.cleanupError}: ${params.command}`,
              exitCode: params.code,
            },
          ]
        : []),
    ],
  };
}

export async function runCronCommandJob(params: {
  job: CronJob;
  abortSignal?: AbortSignal;
  nowMs?: () => number;
}): Promise<CronRunOutcome> {
  const nowMs = params.nowMs ?? Date.now;
  const { payload } = params.job;
  if (payload.kind !== "command") {
    return {
      status: "skipped",
      error: 'command runner requires payload.kind="command"',
    };
  }
  if (!Array.isArray(payload.argv) || payload.argv.length === 0) {
    return {
      status: "skipped",
      error: 'command payload requires non-empty "argv"',
    };
  }

  const command = formatCommand(payload.argv);
  const noOutputTimeoutMs = secondsToMs(payload.noOutputTimeoutSeconds);
  const scheduledBackup = isScheduledBackupCommand(params.job);
  const releaseCustody = scheduledBackup ? beginLifecycleWriteCustody("backup") : undefined;
  let failure: unknown;
  try {
    const produced: { result?: SpawnResult } = {};
    const outputClassifier = createCronCommandOutputClassifier();
    let result: SpawnResult;
    let cleanupFailure: Error | undefined;
    try {
      result = await withCommandProcessScope(async () => {
        const backup = scheduledBackup
          ? resolveCurrentOpenClawCliInvocation(payload.argv.slice(1))
          : undefined;
        const launch = resolveShellCommandLaunch(
          backup ? [backup.command, ...backup.args] : payload.argv,
        );
        const env = backup?.env ? { ...payload.env, ...backup.env } : payload.env;
        produced.result = await runCommandWithTimeout(launch.argv, {
          ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          timeoutMs: secondsToMs(payload.timeoutSeconds) ?? DEFAULT_COMMAND_TIMEOUT_MS,
          ...(payload.cwd ? { cwd: payload.cwd } : {}),
          ...(payload.input !== undefined ? { input: payload.input } : {}),
          ...(env ? { env } : {}),
          ...(noOutputTimeoutMs !== undefined ? { noOutputTimeoutMs } : {}),
          ...(payload.outputMaxBytes !== undefined
            ? { maxOutputBytes: payload.outputMaxBytes }
            : {}),
          onOutputChunk: outputClassifier.onOutputChunk,
          preserveOutputLine: isCronCommandActionCriticalLine,
          ...(params.abortSignal ? { signal: params.abortSignal } : {}),
          killProcessTree: true,
          hostBoundTree: releaseCustody ? "require-extinction" : "release-on-success",
        });
        return produced.result;
      });
    } catch (err) {
      if (!produced.result || !hasCommandProcessCleanupError(err) || !(err instanceof Error)) {
        throw err;
      }
      failure = cleanupFailure = err;
      result = produced.result;
    }
    const termination =
      result.termination === "signal" &&
      params.abortSignal?.reason instanceof Error &&
      params.abortSignal.reason.name === "TimeoutError"
        ? "timeout"
        : result.termination;
    const ok =
      result.code === 0 &&
      !result.killed &&
      termination !== "timeout" &&
      termination !== "no-output-timeout" &&
      termination !== "signal";
    const status: CronRunStatus = ok && !cleanupFailure ? "ok" : "error";
    const silent = !result.stdoutTruncatedBytes && result.stdout.trim() === SILENT_REPLY_TOKEN;
    const rawSummary = buildCronCommandSummary({
      stdout: result.stdout,
      stderr: result.stderr,
      preservedStdoutLines: result.preservedStdoutLines,
      preservedStderrLines: result.preservedStderrLines,
    });
    const rawOutput =
      result.stdout.trim() && result.stderr.trim()
        ? `stdout:\n${result.stdout}\n\nstderr:\n${result.stderr}`
        : result.stdout.trim()
          ? result.stdout
          : result.stderr;
    const prepared =
      status === "ok" ? prepareAgentRunTerminalReply({ rawText: rawOutput }) : undefined;
    const summary =
      prepared && prepared.text !== rawOutput ? prepared.text || undefined : rawSummary;
    const classifiedStdout = result.stdoutTruncatedBytes
      ? outputClassifier.hasMeaningfulOutput("stdout")
      : undefined;
    const classifiedStderr = result.stderrTruncatedBytes
      ? outputClassifier.hasMeaningfulOutput("stderr")
      : undefined;
    const stdoutHasOutput =
      classifiedStdout !== undefined
        ? classifiedStdout
        : hasMeaningfulStreamOutput(result.stdout) ||
          (Boolean(result.stdoutTruncatedBytes) &&
            (result.preservedStdoutLines?.some((line) => hasMeaningfulStreamOutput(line)) ??
              false));
    const stderrHasOutput =
      classifiedStderr !== undefined
        ? classifiedStderr
        : hasMeaningfulStreamOutput(result.stderr) ||
          (Boolean(result.stderrTruncatedBytes) &&
            (result.preservedStderrLines?.some((line) => hasMeaningfulStreamOutput(line)) ??
              false));
    const hasFinalOutput =
      status === "ok" &&
      !silent &&
      (Boolean(result.stdoutTruncatedBytes) ||
        Boolean(result.stderrTruncatedBytes) ||
        prepared?.terminalReply.disposition !== "silent") &&
      (stdoutHasOutput || stderrHasOutput);
    const error = ok
      ? cleanupFailure?.message
      : commandErrorMessage({
          code: result.code,
          signal: result.signal,
          termination,
        });
    const failureNotificationDetail =
      termination === "timeout"
        ? ({ kind: "command-timeout", mode: "wall-clock" } as const)
        : termination === "no-output-timeout"
          ? ({ kind: "command-timeout", mode: "no-output" } as const)
          : termination === "exit" && typeof result.code === "number" && result.code !== 0
            ? ({ kind: "command-exit", exitCode: result.code } as const)
            : undefined;
    return {
      status,
      ...(silent
        ? { replyDisposition: "silent" as const }
        : prepared
          ? { replyDisposition: prepared.terminalReply.disposition }
          : {}),
      ...(error ? { error } : {}),
      ...(failureNotificationDetail
        ? {
            failureNotificationDetail,
            errorClassification:
              failureNotificationDetail.kind === "command-timeout"
                ? ({ kind: "reason", reason: "timeout" } as const)
                : cleanupFailure
                  ? ({ kind: "permanent" } as const)
                  : ({ kind: "permanent", recovery: "schedule" } as const),
          }
        : ok && cleanupFailure
          ? { errorClassification: { kind: "permanent" as const } }
          : {}),
      ...(summary ? { summary } : {}),
      hasFinalOutput,
      diagnostics: buildDiagnostics({
        command,
        status,
        summary,
        code: result.code,
        signal: result.signal,
        stdoutTruncatedBytes: result.stdoutTruncatedBytes,
        stderrTruncatedBytes: result.stderrTruncatedBytes,
        ...(cleanupFailure ? { cleanupError: cleanupFailure.message } : {}),
        nowMs,
      }),
    };
  } catch (err) {
    failure = err;
    const error = err instanceof Error ? err.message : String(err);
    return {
      status: "error",
      error,
      ...(err instanceof Error && "code" in err && err.code === "ENOENT"
        ? { errorClassification: { kind: "permanent", recovery: "enable" } as const }
        : {}),
      diagnostics: {
        summary: error,
        entries: [
          {
            ts: nowMs(),
            source: "exec",
            severity: "error",
            message: `command failed to start: ${command}: ${error}`,
            exitCode: null,
          },
        ],
      },
    };
  } finally {
    releaseCustody?.(failure);
  }
}
