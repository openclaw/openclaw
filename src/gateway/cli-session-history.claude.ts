import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
  asNonNegativeFiniteNumber,
  parseDateStringTimestampMs,
} from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { toAnthropicProgressUpdateText } from "../../packages/ai/src/providers/anthropic-progress-update.js";
import {
  readCliImageTurnContext,
  stripCliImageTurnContext,
} from "../agents/cli-image-turn-correlation.js";
import { hashCliReseedPrompt, parseCliReseedPrompt } from "../agents/cli-runner/reseed-envelope.js";
import { stripCliSessionDriftNote } from "../agents/cli-session-drift.js";
import { resolveClaudeCliProjectsDir } from "../agents/command/claude-cli-project-dir.js";
import type { AgentMessage } from "../agents/runtime/index.js";
import { sanitizeTranscriptMessage } from "../agents/transcript-sanitize.js";
import { isToolCallBlock, isToolResultBlock, resolveToolUseId } from "../chat/tool-content.js";
import type { CliSessionReseedReceipt } from "../config/sessions.js";
import {
  getCliSessionBinding,
  normalizeCliSessionReseedReceipt,
} from "../config/sessions/cli-session-binding.js";
import { bufferClaudeStopHookDraft } from "./cli-session-history.claude-stop-hook.js";
import type {
  ClaudeCliProjectEntry,
  ClaudeHistoryEntryVisitor,
} from "./cli-session-history.claude.types.js";
import { attachOpenClawTranscriptMeta } from "./session-transcript-entry-message.js";

const CLAUDE_CLI_PROVIDER = "claude-cli";

type ClaudeCliMessage = NonNullable<ClaudeCliProjectEntry["message"]>;
type ClaudeCliUsage = ClaudeCliMessage["usage"];
type TranscriptLikeMessage = Record<string, unknown>;
type ToolNameRegistry = Map<string, string>;
type ReseedImportState = {
  receipt?: CliSessionReseedReceipt;
  inspectedFirstUser: boolean;
};

export function decodeClaudeCliProjectEntry(line: string): ClaudeCliProjectEntry {
  const entry: unknown = JSON.parse(line);
  if (!isRecord(entry)) {
    throw new Error("Claude history row must be an object");
  }
  return entry;
}

export function redactClaudeCliHistoryMessage(
  message: TranscriptLikeMessage,
): TranscriptLikeMessage {
  return sanitizeTranscriptMessage(
    message as unknown as AgentMessage,
  ) as unknown as TranscriptLikeMessage;
}

function normalizeClaudeCliSessionId(value: string): string | undefined {
  const sessionId = value.trim();
  return !sessionId ||
    sessionId === "." ||
    sessionId === ".." ||
    path.isAbsolute(sessionId) ||
    sessionId.includes("/") ||
    sessionId.includes("\\")
    ? undefined
    : sessionId;
}

function resolveClaudeSessionCandidate(projectDir: string, sessionId: string): string | undefined {
  const candidate = path.resolve(projectDir, `${sessionId}.jsonl`);
  return candidate.startsWith(`${path.resolve(projectDir)}${path.sep}`) ? candidate : undefined;
}

export function createClaudeReseedImportState(params: {
  localSessionId?: string;
  reseedReceipt?: CliSessionReseedReceipt;
}): ReseedImportState {
  const localSessionId = normalizeOptionalString(params.localSessionId);
  const normalizedReceipt = normalizeCliSessionReseedReceipt(params.reseedReceipt);
  return {
    receipt:
      normalizedReceipt && normalizedReceipt.localSessionId === localSessionId
        ? normalizedReceipt
        : undefined,
    inspectedFirstUser: false,
  };
}

export function resolveClaudeCliHistoryBinding(entry: Parameters<typeof getCliSessionBinding>[0]) {
  const binding = getCliSessionBinding(entry, CLAUDE_CLI_PROVIDER);
  if (!binding || (binding.forkNextResume && !binding.resumeCheckpointId)) {
    return undefined;
  }
  return {
    cliSessionId: binding.sessionId,
    throughCheckpointId: binding.forkNextResume ? binding.resumeCheckpointId : undefined,
    reseedReceipt: binding.reseedReceipt,
  };
}

function resolveClaudeCliUsage(raw: ClaudeCliUsage) {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const input = asNonNegativeFiniteNumber(raw.input_tokens);
  const output = asNonNegativeFiniteNumber(raw.output_tokens);
  const cacheRead = asNonNegativeFiniteNumber(raw.cache_read_input_tokens);
  const cacheWrite = asNonNegativeFiniteNumber(raw.cache_creation_input_tokens);
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined;
  }
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    // Imported sessions bypass the live CLI recorder. Keep missing telemetry
    // distinct from a measured miss when history is projected again.
    ...(cacheRead !== undefined
      ? { cacheRead }
      : { cacheTelemetry: { state: "unavailable" as const } }),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  };
}

function removeContentBlock<T>(content: T[], blockIndex: number): T[] | null {
  content.splice(blockIndex, 1);
  return content.length > 0 ? content : null;
}

function normalizeClaudeCliContent(
  content: string | unknown[],
  toolNameRegistry: ToolNameRegistry,
): string | unknown[] {
  if (!Array.isArray(content)) {
    return content;
  }

  return content.map((item) => {
    if (!isRecord(item)) {
      return item;
    }
    const block = { ...item };
    const type = typeof block.type === "string" ? block.type : "";
    if (type === "thinking") {
      // Claude Code files the notes it writes to the person mid-job ("progress
      // updates") under thinking; its signature names them, so show them as text.
      const progressUpdate = toAnthropicProgressUpdateText({
        thinking: typeof block.thinking === "string" ? block.thinking : "",
        thinkingSignature: typeof block.signature === "string" ? block.signature : undefined,
      });
      if (progressUpdate) {
        return { type: "text", text: progressUpdate.text };
      }
      return block;
    }
    if (type === "tool_use") {
      const id = normalizeOptionalString(block.id) ?? "";
      const name = normalizeOptionalString(block.name) ?? "";
      if (id && name) {
        toolNameRegistry.set(id, name);
      }
      if (block.input !== undefined && block.arguments === undefined) {
        block.arguments = block.input;
      }
      block.type = "toolcall";
      delete block.input;
    } else if (type === "tool_result") {
      block.is_error ??= false;
      const toolUseId = resolveToolUseId(block);
      if (!block.name && toolUseId) {
        const toolName = toolNameRegistry.get(toolUseId);
        if (toolName) {
          block.name = toolName;
        }
      }
    }
    return block;
  });
}

export function appendCoalescedClaudeCliToolMessage(
  messages: TranscriptLikeMessage[],
  message: TranscriptLikeMessage,
): void {
  const prior = messages.at(-1);
  const callBlocks =
    prior?.role === "assistant" && Array.isArray(prior.content) ? prior.content : [];
  const resultBlocks =
    message.role === "user" && Array.isArray(message.content) ? message.content : [];
  if (
    callBlocks.length > 0 &&
    callBlocks.every(isToolCallBlock) &&
    resultBlocks.length > 0 &&
    resultBlocks.every(isToolResultBlock)
  ) {
    const callIds = new Set(
      callBlocks.map(resolveToolUseId).filter((id): id is string => Boolean(id)),
    );
    const allResultsMatch = resultBlocks.every((block) => {
      const toolUseId = resolveToolUseId(block);
      return Boolean(toolUseId && callIds.has(toolUseId));
    });
    if (allResultsMatch) {
      messages[messages.length - 1] = {
        ...prior,
        content: [...callBlocks, ...resultBlocks],
      };
      return;
    }
  }
  messages.push(message);
}

function isClaudeCliVisibleHarnessContext(entry: ClaudeCliProjectEntry): boolean {
  return entry.isCompactSummary === true || entry.isVisibleInTranscriptOnly === true;
}

function isClaudeCliInterrupt(entry: ClaudeCliProjectEntry, content: string | unknown[]): boolean {
  if (
    !Array.isArray(content) ||
    content.length !== 1 ||
    "promptSource" in entry ||
    "turnOrigin" in entry ||
    "turnPosition" in entry ||
    "permissionMode" in entry
  ) {
    return false;
  }
  const block = content[0];
  return (
    isRecord(block) &&
    block.type === "text" &&
    (block.text === "[Request interrupted by user]" ||
      block.text === "[Request interrupted by user for tool use]")
  );
}

function isClaudeCliTaskNotification(
  entry: ClaudeCliProjectEntry,
  content: string | unknown[],
): boolean {
  return (
    isRecord(entry.origin) &&
    entry.origin.kind === "task-notification" &&
    typeof content === "string" &&
    content.startsWith("<task-notification>") &&
    content.endsWith("</task-notification>")
  );
}

export function resolveClaudeCliPromptTextCandidates(
  entry: ClaudeCliProjectEntry,
  content: string | unknown[],
): { text: string; blockIndex?: number }[] {
  if (entry.isMeta === true || isClaudeCliVisibleHarnessContext(entry)) {
    return [];
  }
  if (typeof content === "string") {
    return [{ text: content }];
  }
  if (
    content.some(
      (item) =>
        item !== null && typeof item === "object" && "type" in item && item.type === "tool_result",
    )
  ) {
    return [];
  }
  return content.flatMap((item, blockIndex) =>
    item !== null &&
    typeof item === "object" &&
    "type" in item &&
    item.type === "text" &&
    "text" in item &&
    typeof item.text === "string"
      ? [{ text: item.text, blockIndex }]
      : [],
  );
}

function resolveClaudeCliInternalSourceTool(text: string): string | undefined {
  if (stripCliSessionDriftNote(`${text}\n\n`) === "") {
    return "cli_session_resume";
  }
  if (
    /^<command-name>\/compact<\/command-name>\s*<command-message>compact<\/command-message>\s*<command-args>[\s\S]*<\/command-args>$/u.test(
      text,
    ) ||
    /^<local-command-stdout>Compacted\s*<\/local-command-stdout>$/u.test(text)
  ) {
    return "claude_cli_command";
  }
  return undefined;
}

export function parseClaudeCliHistoryEntry(
  entry: ClaudeCliProjectEntry,
  cliSessionId: string,
  sourceLineNumber: number,
  toolNameRegistry: ToolNameRegistry,
  options: {
    reseedMode: "recover" | "preserve";
    reseedState?: ReseedImportState;
  },
): TranscriptLikeMessage | null {
  if (
    entry.isSidechain === true ||
    entry.isMeta === true ||
    !entry.message ||
    typeof entry.message !== "object"
  ) {
    return null;
  }
  const type = typeof entry.type === "string" ? entry.type : undefined;
  const role = typeof entry.message.role === "string" ? entry.message.role : undefined;
  if ((type !== "user" && type !== "assistant") || role !== type) {
    return null;
  }
  if (type === "assistant" && entry.message.model === "<synthetic>") {
    return null;
  }

  const timestamp = parseDateStringTimestampMs(entry.timestamp);
  const externalId = normalizeOptionalString(entry.uuid);
  const baseMeta = {
    id: externalId ?? `${CLAUDE_CLI_PROVIDER}:${cliSessionId}:line:${sourceLineNumber}`,
    importedFrom: CLAUDE_CLI_PROVIDER,
    cliSessionId,
    ...(externalId ? { externalId } : {}),
  };

  let content =
    typeof entry.message.content === "string" || Array.isArray(entry.message.content)
      ? normalizeClaudeCliContent(entry.message.content, toolNameRegistry)
      : undefined;
  if (content === undefined) {
    return null;
  }

  if (type === "user") {
    if (isClaudeCliInterrupt(entry, content)) {
      return null;
    }
    let recoveredImageTurnKey: string | undefined;
    const reseedState = options.reseedState;
    const promptTextCandidates = resolveClaudeCliPromptTextCandidates(entry, content);
    if (
      options.reseedMode === "recover" &&
      reseedState &&
      !reseedState.inspectedFirstUser &&
      promptTextCandidates.length > 0
    ) {
      reseedState.inspectedFirstUser = true;
      if (reseedState.receipt) {
        const candidate = promptTextCandidates.length === 1 ? promptTextCandidates[0] : undefined;
        if (candidate && hashCliReseedPrompt(candidate.text) === reseedState.receipt.promptHash) {
          if (candidate.blockIndex === undefined || !Array.isArray(content)) {
            return null;
          }
          recoveredImageTurnKey = readCliImageTurnContext(candidate.text);
          const nextContent = removeContentBlock(content, candidate.blockIndex);
          if (!nextContent) {
            return null;
          }
          content = nextContent;
        }
      } else {
        for (const candidate of promptTextCandidates) {
          const reseedPrompt = parseCliReseedPrompt(candidate.text);
          if (reseedPrompt.kind === "legacy") {
            if (candidate.blockIndex === undefined) {
              if (!reseedPrompt.userMessage) {
                return null;
              }
              content = reseedPrompt.userMessage;
            } else if (Array.isArray(content)) {
              if (!reseedPrompt.userMessage) {
                const contentWithoutReseed = removeContentBlock(content, candidate.blockIndex);
                if (!contentWithoutReseed) {
                  return null;
                }
                content = contentWithoutReseed;
                break;
              }
              const block = content[candidate.blockIndex];
              if (block && typeof block === "object") {
                (block as Record<string, unknown>).text = reseedPrompt.userMessage;
              }
            }
            break;
          }
        }
      }
    }
    const candidates = resolveClaudeCliPromptTextCandidates(entry, content);
    const prompt = candidates.length === 1 ? candidates[0] : undefined;
    const internalSourceTool = prompt ? resolveClaudeCliInternalSourceTool(prompt.text) : undefined;
    const cliImageTurnKey =
      recoveredImageTurnKey ?? (prompt ? readCliImageTurnContext(prompt.text) : undefined);
    if (prompt && cliImageTurnKey) {
      const text = stripCliImageTurnContext(prompt.text, cliImageTurnKey);
      if (typeof content === "string") {
        content = text;
      } else if (prompt.blockIndex !== undefined) {
        const block = content[prompt.blockIndex];
        if (isRecord(block)) {
          block.text = text;
        }
      }
    }
    const sourceTool = isClaudeCliTaskNotification(entry, content)
      ? "claude_cli_task_notification"
      : isClaudeCliVisibleHarnessContext(entry)
        ? "cli_harness_context"
        : internalSourceTool;
    const provenance = sourceTool ? { kind: "internal_system", sourceTool } : undefined;
    return attachOpenClawTranscriptMeta(
      {
        role: "user",
        content,
        ...(internalSourceTool ? { display: false } : {}),
        ...(provenance ? { provenance } : {}),
        ...(timestamp !== undefined ? { timestamp } : {}),
      },
      { ...baseMeta, ...(cliImageTurnKey ? { cliImageTurnKey } : {}) },
    ) as TranscriptLikeMessage;
  }

  const usage = resolveClaudeCliUsage(entry.message.usage);
  return attachOpenClawTranscriptMeta(
    {
      role: "assistant",
      content,
      api: "anthropic-messages",
      provider: CLAUDE_CLI_PROVIDER,
      ...(normalizeOptionalString(entry.message.model) ? { model: entry.message.model } : {}),
      ...(normalizeOptionalString(entry.message.stop_reason)
        ? {
            stopReason:
              entry.message.stop_reason === "tool_use" ? "toolUse" : entry.message.stop_reason,
          }
        : {}),
      ...(usage ? { usage } : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
    },
    baseMeta,
  ) as TranscriptLikeMessage;
}

export async function resolveClaudeCliSessionFilePathAsync(params: {
  cliSessionId: string;
  projectsDir?: string;
}): Promise<string | undefined> {
  const sessionId = normalizeClaudeCliSessionId(params.cliSessionId);
  if (!sessionId) {
    return undefined;
  }
  const projectsDir = params.projectsDir ?? resolveClaudeCliProjectsDir();
  let projectEntries: fs.Dirent[];
  try {
    projectEntries = await fs.promises.readdir(projectsDir, { withFileTypes: true });
  } catch {
    return undefined;
  }

  const batchSize = 16;
  for (let offset = 0; offset < projectEntries.length; offset += batchSize) {
    const candidates = await Promise.all(
      projectEntries.slice(offset, offset + batchSize).map(async (entry) => {
        if (!entry.isDirectory()) {
          return undefined;
        }
        const candidate = resolveClaudeSessionCandidate(
          path.join(projectsDir, entry.name),
          sessionId,
        );
        if (!candidate) {
          return undefined;
        }
        try {
          await fs.promises.access(candidate);
          return candidate;
        } catch {
          return undefined;
        }
      }),
    );
    const candidate = candidates.find((value) => value !== undefined);
    if (candidate) {
      return candidate;
    }
  }
  return undefined;
}

export async function visitClaudeCliProjectEntries(
  filePath: string,
  throughCheckpointId: string | undefined,
  visit: ClaudeHistoryEntryVisitor,
  byteLength?: number,
): Promise<boolean> {
  if (byteLength === 0) {
    return throughCheckpointId === undefined;
  }
  const file = await fs.promises.open(filePath, "r");
  const openCursor = () => {
    const input = file.createReadStream({
      start: 0,
      autoClose: false,
      encoding: "utf8",
      ...(byteLength === undefined ? {} : { end: byteLength - 1 }),
    });
    const lines = readline.createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    return {
      lines,
      close() {
        lines.close();
        input.destroy();
      },
    };
  };
  const primary = openCursor();
  let replayCursor: ReturnType<typeof openCursor> | undefined;
  let rewind: AsyncIterator<string> | undefined;
  let rewindLine = 0;
  let lineNumber = 0;
  let bytesSinceYield = 0;
  const draft = bufferClaudeStopHookDraft(visit, async (from, through) => {
    replayCursor ??= openCursor();
    rewind ??= replayCursor.lines[Symbol.asyncIterator]();
    while (rewindLine < through) {
      const next = await rewind.next();
      if (next.done) {
        throw new Error("Claude history ended before its buffered reply");
      }
      if (++rewindLine < from) {
        continue;
      }
      let entry: ClaudeCliProjectEntry;
      try {
        entry = decodeClaudeCliProjectEntry(next.value);
      } catch {
        continue;
      }
      if (entry.isSidechain !== true) {
        visit(entry, rewindLine, next.value.length);
      }
    }
  });
  try {
    for await (const line of primary.lines) {
      lineNumber++;
      const lineBytes = Buffer.byteLength(line, "utf8");
      bytesSinceYield += lineBytes + 1;
      if (bytesSinceYield >= 256 * 1024) {
        bytesSinceYield = 0;
        await yieldToEventLoop();
      }
      if (!line.trim()) {
        continue;
      }
      let entry: ClaudeCliProjectEntry;
      try {
        entry = decodeClaudeCliProjectEntry(line);
      } catch {
        continue;
      }
      await draft.accept(entry, lineNumber, line.length, lineBytes);
      if (throughCheckpointId !== undefined && entry.uuid === throughCheckpointId) {
        await draft.flush();
        return true;
      }
    }
    await draft.finish();
    return throughCheckpointId === undefined;
  } finally {
    replayCursor?.close();
    primary.close();
    await file.close();
  }
}

export type ClaudeCliFallbackSeed = {
  summaryText?: string;
  recentTurns: TranscriptLikeMessage[];
};

export async function readClaudeCliFallbackSeed(params: {
  cliSessionId: string;
  throughCheckpointId?: string;
  projectsDir?: string;
}): Promise<ClaudeCliFallbackSeed | undefined> {
  const filePath = await resolveClaudeCliSessionFilePathAsync(params);
  if (!filePath) {
    return undefined;
  }

  let pendingSummary: string | undefined;
  let lastSummary: string | undefined;
  let lastBoundaryFallback: string | undefined;
  let windowedTurns: TranscriptLikeMessage[] = [];
  const toolNameRegistry: ToolNameRegistry = new Map();

  try {
    const complete = await visitClaudeCliProjectEntries(
      filePath,
      params.throughCheckpointId,
      (parsed, lineNumber) => {
        const explicitSummary =
          parsed.type === "summary" ? normalizeOptionalString(parsed.summary) : undefined;
        if (explicitSummary) {
          pendingSummary = explicitSummary;
          return;
        }

        if (parsed.type === "system" && parsed.subtype === "compact_boundary") {
          lastSummary = pendingSummary;
          pendingSummary = undefined;
          lastBoundaryFallback = normalizeOptionalString(parsed.content) ?? lastBoundaryFallback;
          windowedTurns = [];
          toolNameRegistry.clear();
          return;
        }

        const message = parseClaudeCliHistoryEntry(
          parsed,
          params.cliSessionId,
          lineNumber,
          toolNameRegistry,
          {
            reseedMode: "preserve",
          },
        );
        if (message) {
          appendCoalescedClaudeCliToolMessage(windowedTurns, message);
        }
      },
    );
    if (!complete) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  const resolvedSummaryText = lastSummary ?? pendingSummary ?? lastBoundaryFallback;
  if (!resolvedSummaryText && windowedTurns.length === 0) {
    return undefined;
  }
  return {
    ...(resolvedSummaryText ? { summaryText: resolvedSummaryText } : {}),
    recentTurns: windowedTurns,
  };
}
