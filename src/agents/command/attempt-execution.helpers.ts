import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { stripMixedSilentReplyTokens } from "../../auto-reply/reply/mixed-silent-reply-tokens.js";
import { messageToolOwnsVisibleReply } from "../../auto-reply/source-reply-delivery-mode.js";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../../auto-reply/tokens.js";
import {
  isToolCallBlock,
  resolveToolUseId,
  type ToolContentBlock,
} from "../../chat/tool-content.js";
import {
  type SessionTranscriptRuntimeTarget,
  waitForSessionTranscriptProjection,
} from "../../config/sessions/session-accessor.js";
import { captureSessionActorStorageOwner } from "../../config/sessions/session-actor-storage-binding.js";
import { readSessionEntryInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { InternalSessionEntry, SessionEntry } from "../../config/sessions/types.js";
import {
  type ClaudeCliFallbackSeed,
  readClaudeCliFallbackSeed,
  resolveClaudeCliHistoryBinding,
  visitClaudeCliProjectEntries,
} from "../../gateway/cli-session-history.claude.js";
import { sleep } from "../../utils/sleep.js";
import {
  prepareAgentRunTerminalReply,
  type PreparedAgentRunTerminalReply,
} from "../agent-run-terminal-reply.js";
import type { AgentRunTerminalReplySnapshot } from "../agent-run-terminal-reply.types.js";
import type { ExecApprovalContinuationPromptRange } from "../bash-tools.exec-approval-output.js";
import {
  isClaudeCliProvider,
  isClaudeToolResultBlockType,
  isClaudeToolUseBlockType,
} from "../cli-output-records.js";
import { readCliMcpReplay } from "../cli-runner/completion-mcp-startup.js";
import { cliBackendLog } from "../cli-runner/log.js";
import { getCliSessionBinding } from "../cli-session.js";
import { resolveClaudeCliProjectDirForWorkspace } from "./claude-cli-project-dir.js";
import type { AgentCommandOpts } from "./types.js";

const CLAUDE_CLI_TRANSCRIPT_MAX_RECORDS = 500;

function normalizeClaudeCliSessionId(sessionId: string | undefined): string | undefined {
  const trimmed = sessionId?.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("/") || trimmed.includes("\\")) {
    return undefined;
  }
  return trimmed;
}

type JsonlFileScan = { fileExists: boolean; hasResumableHistory: boolean };

async function readCliTranscriptFile<T>(
  filePath: string,
  missing: T,
  read: (file: FileHandle, size: number) => Promise<T>,
): Promise<T> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return missing;
    }
    const file = await fs.open(filePath, "r");
    try {
      return await read(file, stat.size);
    } finally {
      await file.close();
    }
  } catch {
    return missing;
  }
}

async function scanJsonlFile(filePath: string): Promise<JsonlFileScan> {
  return await readCliTranscriptFile<JsonlFileScan>(
    filePath,
    { fileExists: false, hasResumableHistory: false },
    async (fh) => {
      const rl = readline.createInterface({ input: fh.createReadStream({ encoding: "utf-8" }) });
      let recordCount = 0;
      for await (const line of rl) {
        if (!line.trim()) {
          continue;
        }
        recordCount++;
        if (recordCount > CLAUDE_CLI_TRANSCRIPT_MAX_RECORDS) {
          break;
        }
        const row = safeParseJsonRecord(line);
        const message = row?.message;
        if (
          isRecord(message) &&
          (message.role === "assistant" ||
            (row?.type === "user" && row.isCompactSummary === true && message.role === "user"))
        ) {
          return { fileExists: true, hasResumableHistory: true };
        }
      }
      return { fileExists: true, hasResumableHistory: false };
    },
  );
}

/** Checks whether the active SQLite history contains a persisted assistant turn. */
export async function sessionTranscriptHasContent(
  target: SessionTranscriptRuntimeTarget | undefined,
  abortSignal?: AbortSignal,
): Promise<boolean> {
  if (!target) {
    return false;
  }
  abortSignal?.throwIfAborted();
  const source = captureSessionActorStorageOwner(target, {
    assertCurrent() {
      abortSignal?.throwIfAborted();
    },
    authorize() {},
  });
  const capturedTarget = { ...target, ...(source ? { storePath: source.path } : {}) };
  await waitForSessionTranscriptProjection(capturedTarget, abortSignal);
  const { readSessionTranscriptBoundedMessageTailPageAsync } =
    await import("../../gateway/session-transcript-readers.js");
  const { events } = await readSessionTranscriptBoundedMessageTailPageAsync(
    capturedTarget,
    { maxBytes: 5 * 1024 * 1024, maxMessages: 500, offset: 0 },
    abortSignal,
  );
  return events.some(
    ({ event }) =>
      isRecord(event) &&
      event.type === "message" &&
      isRecord(event.message) &&
      event.message.role === "assistant",
  );
}

function claudeCliSessionTranscriptPath(params: {
  sessionId: string | undefined;
  workspaceDir: string | undefined;
  homeDir?: string;
}): string | null {
  const sessionId = normalizeClaudeCliSessionId(params.sessionId);
  if (!sessionId) {
    return null;
  }
  const workspaceDir = params.workspaceDir?.trim();
  if (!workspaceDir) {
    return null;
  }
  return path.join(
    resolveClaudeCliProjectDirForWorkspace({
      workspaceDir,
      homeDir: params.homeDir,
    }),
    `${sessionId}.jsonl`,
  );
}

const CLAUDE_CLI_TRANSCRIPT_FLUSH_GRACE_MS = 250;
const CLAUDE_CLI_ORPHAN_PROBE_TAIL_BYTES = 1024 * 1024;

export async function claudeCliSessionTranscriptHasContent(
  params: Parameters<typeof claudeCliSessionTranscriptPath>[0],
): Promise<boolean> {
  const expectedPath = claudeCliSessionTranscriptPath(params);
  if (!expectedPath) {
    return false;
  }
  const first = await scanJsonlFile(expectedPath);
  if (first.hasResumableHistory) {
    return true;
  }
  await sleep(CLAUDE_CLI_TRANSCRIPT_FLUSH_GRACE_MS);
  const second = await scanJsonlFile(expectedPath);
  if (second.hasResumableHistory) {
    return true;
  }
  const sessionId = normalizeClaudeCliSessionId(params.sessionId);
  cliBackendLog.warn(
    `claude-cli transcript check v4 miss (sessionId-deterministic path, grace ${CLAUDE_CLI_TRANSCRIPT_FLUSH_GRACE_MS}ms): sessionId=${sessionId ?? ""} expectedPath=${expectedPath} fileExists=${second.fileExists}`,
  );
  return false;
}

function toToolContentBlocks(content: unknown): ToolContentBlock[] | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  return content.filter((item): item is ToolContentBlock =>
    Boolean(item && typeof item === "object"),
  );
}

export async function claudeCliSessionTranscriptHasOrphanedToolUse(
  params: Parameters<typeof claudeCliSessionTranscriptPath>[0] & { throughCheckpointId?: string },
): Promise<boolean> {
  const expectedPath = claudeCliSessionTranscriptPath(params);
  if (!expectedPath) {
    return false;
  }
  return await readCliTranscriptFile(expectedPath, false, async (fh, size) => {
    let lastAssistantToolUseIds: Set<string> = new Set();
    let answeredToolResultIds: Set<string> = new Set();
    const visit = (rec: Record<string, unknown> | undefined) => {
      if (rec?.isSidechain === true || (rec?.type !== "user" && rec?.type !== "assistant")) {
        return;
      }
      const message = asOptionalRecord(rec.message);
      const role = message?.role;
      if (role === "assistant") {
        lastAssistantToolUseIds = new Set();
        answeredToolResultIds = new Set();
      } else if (role !== "user") {
        return;
      }
      for (const block of toToolContentBlocks(message?.content) ?? []) {
        const target =
          role === "assistant" && isClaudeToolUseBlockType(block.type)
            ? lastAssistantToolUseIds
            : isClaudeToolResultBlockType(block.type)
              ? answeredToolResultIds
              : undefined;
        if (target) {
          const id = resolveToolUseId(block);
          if (id) {
            target.add(id);
          }
        }
      }
    };
    if (params.throughCheckpointId !== undefined) {
      const found = await visitClaudeCliProjectEntries(
        expectedPath,
        params.throughCheckpointId,
        visit,
        size,
      );
      if (!found) {
        return false;
      }
    } else {
      const tailBytes = Math.min(size, CLAUDE_CLI_ORPHAN_PROBE_TAIL_BYTES);
      const start = size - tailBytes;
      const buffer = Buffer.alloc(tailBytes);
      const { bytesRead } = await fh.read(buffer, 0, tailBytes, start);
      let tailText = buffer.toString("utf-8", 0, bytesRead);
      if (start > 0) {
        const firstNewline = tailText.indexOf("\n");
        tailText = firstNewline === -1 ? "" : tailText.slice(firstNewline + 1);
      }
      for (const line of tailText.split(/\r?\n/)) {
        if (line.trim()) {
          visit(safeParseJsonRecord(line));
        }
      }
    }
    for (const id of lastAssistantToolUseIds) {
      if (!answeredToolResultIds.has(id)) {
        return true;
      }
    }
    return false;
  });
}

export function resolveFallbackRetryPrompt(params: {
  body: string;
  isFallbackRetry: boolean;
  sessionHasHistory?: boolean;
  priorContextPrelude?: string;
}): string {
  if (!params.isFallbackRetry) {
    return params.body;
  }
  const prelude = params.priorContextPrelude?.trim();
  if (!params.sessionHasHistory && !prelude) {
    return params.body;
  }
  // Retain the original task: failed history may not contain enough context to reconstruct it.
  const retryMarked = `[Retry after the previous model attempt failed or timed out]\n\n${params.body}`;
  return prelude ? `${prelude}\n\n${retryMarked}` : retryMarked;
}

const CLAUDE_CLI_FALLBACK_PRELUDE_DEFAULT_CHAR_BUDGET = 8_000;
const CLAUDE_CLI_FALLBACK_PRELUDE_MIN_TURN_CHARS = 64;

function extractFallbackTurnText(message: ClaudeCliFallbackSeed["recentTurns"][number]): string {
  const content = message.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (!block || typeof block !== "object") {
      continue;
    }
    const rec = block as Record<string, unknown>;
    if (typeof rec.text === "string") {
      parts.push(rec.text);
      continue;
    }
    // Tool calls: render as a compact "(tool: name)" hint so the fallback
    // model sees the conversation flow without the full tool argument blob,
    // which is rarely useful out of context and chews through char budget.
    if (isToolCallBlock(rec) && typeof rec.name === "string") {
      parts.push(`(tool call: ${rec.name})`);
      continue;
    }
    if (rec.type === "tool_result") {
      const inner = typeof rec.content === "string" ? rec.content : undefined;
      if (inner) {
        parts.push(`(tool result: ${inner})`);
      } else {
        parts.push("(tool result)");
      }
    }
  }
  return parts.join("\n").trim();
}

function formatFallbackTurns(
  turns: Readonly<ClaudeCliFallbackSeed["recentTurns"]>,
  remainingBudget: number,
): string {
  if (turns.length === 0 || remainingBudget <= 0) {
    return "";
  }
  const lines: string[] = [];
  let consumed = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (!turn || typeof turn !== "object") {
      continue;
    }
    const role = turn.role;
    if (role !== "user" && role !== "assistant") {
      continue;
    }
    const text = extractFallbackTurnText(turn);
    if (!text) {
      continue;
    }
    const line = `${role}: ${text}`;
    if (consumed + line.length + 1 > remainingBudget) {
      break;
    }
    lines.push(line);
    consumed += line.length + 1;
  }
  lines.reverse();
  return lines.join("\n");
}

/** Prefer the harvested summary, then retain recent turns within the fallback prompt budget. */
export async function buildClaudeCliFallbackContextPrelude(
  entry: Parameters<typeof resolveClaudeCliHistoryBinding>[0],
): Promise<string> {
  const binding = resolveClaudeCliHistoryBinding(entry);
  if (!binding) {
    return "";
  }
  const seed = await readClaudeCliFallbackSeed(binding);
  if (!seed) {
    return "";
  }
  const heading = "## Prior session context (from claude-cli)";
  const sections: string[] = [heading];
  let remaining = CLAUDE_CLI_FALLBACK_PRELUDE_DEFAULT_CHAR_BUDGET - heading.length;
  if (seed.summaryText) {
    const summarySection = `\nSummary of earlier conversation:\n${seed.summaryText}`;
    if (summarySection.length <= remaining) {
      sections.push(summarySection);
      remaining -= summarySection.length;
    } else {
      // Truncate the summary at a word boundary if it's huge; clearly mark
      // the truncation so the fallback model treats the prelude as a hint,
      // not exhaustive state.
      const slice = truncateUtf16Safe(seed.summaryText, Math.max(0, remaining - 64));
      const lastBreak = slice.lastIndexOf(" ");
      const trimmed = lastBreak > 0 ? slice.slice(0, lastBreak).trimEnd() : slice.trimEnd();
      sections.push(`\nSummary of earlier conversation (truncated):\n${trimmed} …`);
      remaining = 0;
    }
  }
  if (remaining > CLAUDE_CLI_FALLBACK_PRELUDE_MIN_TURN_CHARS && seed.recentTurns.length > 0) {
    const text = formatFallbackTurns(seed.recentTurns, remaining - 32);
    if (text) {
      sections.push(`\nRecent turns:\n${text}`);
    }
  }
  // No summary AND no fittable turns => nothing to seed beyond the heading,
  // which would just confuse the model. Drop the prelude entirely.
  if (sections.length === 1) {
    return "";
  }
  return sections.join("\n");
}

/** Withholds only a possible exact leading control line while ACP is producing output. */
export function createAcpVisibleTextAccumulator() {
  let visibleText = "";
  let rawText = "";
  let released = false;
  let prepared: PreparedAgentRunTerminalReply | undefined;
  const finalize = () => (prepared ??= prepareAgentRunTerminalReply({ rawText }));

  return {
    consume(chunk: string): { text: string; delta: string } | null {
      if (!chunk) {
        return null;
      }
      const delta =
        rawText && chunk.startsWith(rawText) && chunk.length > rawText.length
          ? chunk.slice(rawText.length)
          : chunk;
      rawText += delta;
      if (!released) {
        const candidate = rawText.trimStart().toUpperCase();
        const stripped = stripMixedSilentReplyTokens(rawText);
        if (SILENT_REPLY_TOKEN.startsWith(candidate) || isSilentReplyText(candidate)) {
          // A literal newline ends the one permitted control line. Its suffix
          // is ordinary text, even if it spells another control token.
          if (stripped === null) {
            return null;
          }
        }
        released = true;
        visibleText = stripped ?? rawText;
        return visibleText ? { text: visibleText, delta: visibleText } : null;
      }
      visibleText += delta;
      return { text: visibleText, delta };
    },
    finalize(): string {
      return finalize().text;
    },
    finalizeRaw(): string {
      return rawText;
    },
    finalizeReplySnapshot(): AgentRunTerminalReplySnapshot {
      return finalize().terminalReply;
    },
  };
}

export function rebaseExecApprovalContinuationPromptRange(params: {
  body: string;
  prompt: string;
  range?: ExecApprovalContinuationPromptRange;
}): ExecApprovalContinuationPromptRange | undefined {
  if (!params.range) {
    return undefined;
  }
  if (!params.prompt.endsWith(params.body)) {
    throw new Error("exec approval continuation prompt range could not be rebased");
  }
  const offset = params.prompt.length - params.body.length;
  return {
    start: offset + params.range.start,
    end: offset + params.range.end,
  };
}

/** Restores completion tools only on runtimes that enforce the captured requester cap. */
export function resolveCompletionToolPolicy(params: {
  run: { sessionEntry: SessionEntry | undefined; opts: AgentCommandOpts };
  trustedSubagentAnnounceHandoff: boolean;
  isSubagentAnnounceHandoff: boolean;
  isRawModelRun: boolean;
  isCliExecutionProvider: boolean;
  cliExecutionProvider: string;
  completionNeedsMessageDelivery: boolean;
}) {
  const { run, completionNeedsMessageDelivery, isSubagentAnnounceHandoff } = params;
  const cliMcpReplay =
    params.trustedSubagentAnnounceHandoff &&
    params.isCliExecutionProvider &&
    run.opts.privateCompletion &&
    run.opts.toolsAllow === undefined &&
    run.opts.trustedInternalHandoff
      ? readCliMcpReplay(
          run.opts.trustedInternalHandoff,
          run.sessionEntry,
          params.cliExecutionProvider,
        )
      : undefined;
  const completionRetainsRequesterTools =
    params.trustedSubagentAnnounceHandoff &&
    !params.isRawModelRun &&
    (!params.isCliExecutionProvider ||
      ((isClaudeCliProvider(params.cliExecutionProvider) || cliMcpReplay !== undefined) &&
        run.sessionEntry?.execHost !== "node" &&
        !run.opts.trustedInternalHandoff?.settleBatch &&
        !messageToolOwnsVisibleReply(run.opts))) &&
    (!messageToolOwnsVisibleReply(run.opts) || completionNeedsMessageDelivery);
  // CLI message-only delivery keeps its existing narrow grant. A denied completion
  // must clear an explicit cap so its owner can relay frozen text tool-free.
  const runtimeToolsAllow = isSubagentAnnounceHandoff
    ? completionRetainsRequesterTools
      ? run.opts.toolsAllow
      : completionNeedsMessageDelivery
        ? ["message"]
        : undefined
    : run.opts.toolsAllow;
  const disableTools =
    run.opts.modelRun === true ||
    (isSubagentAnnounceHandoff &&
      !completionRetainsRequesterTools &&
      !completionNeedsMessageDelivery);
  return {
    completionRetainsRequesterTools,
    runtimeToolsAllow,
    disableTools,
    cliMcpReplay: completionRetainsRequesterTools ? cliMcpReplay : undefined,
  };
}

export function canClearCliSessionEntryForFreshRetry(params: {
  currentEntry: InternalSessionEntry | undefined;
  cachedEntry: InternalSessionEntry | undefined;
  expectedSessionId: string;
  runId: string;
  provider: string;
  expectedCliSessionId: string;
}): boolean {
  const { currentEntry, cachedEntry } = params;
  if (!currentEntry || currentEntry.sessionId !== params.expectedSessionId) {
    return false;
  }
  if (
    cachedEntry?.lifecycleRevision !== undefined &&
    currentEntry.lifecycleRevision !== cachedEntry.lifecycleRevision
  ) {
    return false;
  }
  if (
    currentEntry.activeWriterRunId !== undefined &&
    currentEntry.activeWriterRunId !== params.runId &&
    currentEntry.activeWriterRunId !== cachedEntry?.activeWriterRunId
  ) {
    return false;
  }
  return (
    getCliSessionBinding(currentEntry, params.provider)?.sessionId === params.expectedCliSessionId
  );
}

export function createBeforeFreshCliSessionRetryHandler(params: {
  hasNewMediaTask: () => boolean;
  agentId: string;
  sessionKey: string;
  storePath: string;
  expectedSessionId: string;
  runId: string;
  provider: string;
  getCachedEntry: () => InternalSessionEntry | undefined;
  assertSettlementCurrent: () => void;
  onClearing: (reason: string) => void;
  clearCliBinding: (
    expectedCliSessionId?: string,
    activeSessionEntry?: SessionEntry,
  ) => Promise<boolean>;
}) {
  return async (retry: { sessionId: string; reason: string }) => {
    if (params.hasNewMediaTask()) {
      return false;
    }
    const currentEntry = (await readSessionEntryInWorker(
      {
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        storePath: params.storePath,
        readConsistency: "latest",
      },
      params.assertSettlementCurrent,
    )) as InternalSessionEntry | undefined;
    params.assertSettlementCurrent();
    if (
      params.hasNewMediaTask() ||
      !canClearCliSessionEntryForFreshRetry({
        currentEntry,
        cachedEntry: params.getCachedEntry(),
        expectedSessionId: params.expectedSessionId,
        runId: params.runId,
        provider: params.provider,
        expectedCliSessionId: retry.sessionId,
      })
    ) {
      return false;
    }
    params.onClearing(retry.reason);
    return await params.clearCliBinding(
      retry.sessionId,
      currentEntry ? structuredClone(currentEntry) : undefined,
    );
  };
}
