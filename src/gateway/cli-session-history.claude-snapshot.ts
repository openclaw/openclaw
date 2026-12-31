import fs from "node:fs";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readCliImageTurnContext } from "../agents/cli-image-turn-correlation.js";
import { isClaudeToolUseBlockType } from "../agents/cli-output-records.js";
import type { CliSessionReseedReceipt } from "../config/sessions.js";
import { normalizeCliSessionReseedReceipt } from "../config/sessions/cli-session-binding.js";
import {
  appendCoalescedClaudeCliToolMessage,
  createClaudeReseedImportState,
  visitClaudeCliProjectEntries,
  parseClaudeCliHistoryEntry,
  redactClaudeCliHistoryMessage,
  resolveClaudeCliPromptTextCandidates,
  resolveClaudeCliSessionFilePathAsync,
} from "./cli-session-history.claude.js";
import type { ClaudeCliProjectEntry } from "./cli-session-history.claude.types.js";

const OVERSIZED_JSONL_LINE_CHARS = 1024 * 1024;
const OVERSIZED_HISTORY_PLACEHOLDER =
  "[Claude CLI history record omitted from context because it exceeded 1 MiB.]";
type Message = Record<string, unknown>;
export type ClaudeCliHistoryParams = {
  cliSessionId: string;
  projectsDir?: string;
  throughCheckpointId?: string;
  localSessionId?: string;
  reseedReceipt?: CliSessionReseedReceipt;
};

function readFinalSourceSendId(block: Message): unknown {
  const input = asOptionalRecord(block.input);
  return block.name === "mcp__openclaw__message" &&
    input?.action === "send" &&
    input.final !== false
    ? block.id
    : undefined;
}

function isSourceReplyReceipt(block: Message): boolean {
  const receipt = Array.isArray(block.content) ? asOptionalRecord(block.content[0]) : undefined;
  return (
    block.is_error !== true &&
    receipt?.type === "text" &&
    typeof receipt.text === "string" &&
    receipt.text.split("\n", 1)[0] ===
      "Sent visible reply to the current source conversation via internal-ui."
  );
}

function readOversizedImageTurnKey(entry: ClaudeCliProjectEntry): string | undefined {
  const content = entry.message?.content;
  if (
    entry.type !== "user" ||
    !Array.isArray(content) ||
    !content.some((block) => asOptionalRecord(block)?.type === "image")
  ) {
    return undefined;
  }
  const prompts = resolveClaudeCliPromptTextCandidates(entry, content);
  const prompt = prompts.length === 1 ? prompts[0]?.text : undefined;
  return prompt && prompt.length <= OVERSIZED_JSONL_LINE_CHARS
    ? readCliImageTurnContext(prompt)
    : undefined;
}

function projectOversizedClaudeEntry(entry: ClaudeCliProjectEntry): ClaudeCliProjectEntry | null {
  const type = entry.type;
  const message = asOptionalRecord(entry.message);
  if ((type !== "user" && type !== "assistant") || !message || message.role !== type) {
    return null;
  }
  const boundedString = (value: unknown, max: number) =>
    typeof value === "string" && value.length <= max ? value : undefined;
  let content: string | Message[] = OVERSIZED_HISTORY_PLACEHOLDER;
  if (type === "user" && Array.isArray(message.content) && message.content.length) {
    const toolResults: Message[] = [];
    for (const value of message.content) {
      const block = asOptionalRecord(value);
      const toolUseId = boundedString(block?.tool_use_id, 1_024);
      if (block?.type !== "tool_result" || !toolUseId) {
        toolResults.length = 0;
        break;
      }
      if (toolResults.length < 64) {
        toolResults.push({
          type: "tool_result",
          tool_use_id: toolUseId,
          ...(block.is_error === true ? { is_error: true } : {}),
          content: OVERSIZED_HISTORY_PLACEHOLDER,
          __openclaw: { truncated: true, reason: "oversized" },
        });
      }
    }
    if (toolResults.length) {
      content = toolResults;
    }
  }
  const rawUsage = asOptionalRecord(message.usage);
  const usage = rawUsage
    ? Object.fromEntries(
        [
          "input_tokens",
          "output_tokens",
          "cache_read_input_tokens",
          "cache_creation_input_tokens",
        ].flatMap((key) => (Number.isFinite(rawUsage[key]) ? [[key, rawUsage[key]]] : [])),
      )
    : undefined;
  return {
    type,
    timestamp: boundedString(entry.timestamp, 128),
    uuid: boundedString(entry.uuid, 1_024),
    isSidechain: entry.isSidechain === true,
    isMeta: entry.isMeta === true,
    isCompactSummary: entry.isCompactSummary === true,
    isVisibleInTranscriptOnly: entry.isVisibleInTranscriptOnly === true,
    message: {
      role: type,
      content,
      model: boundedString(message.model, 256),
      stop_reason: boundedString(message.stop_reason, 128),
      usage,
    },
  };
}

function splitProgressUpdates(message: Message, source: unknown): Message[] {
  const { usage: _usage, content, ...rest } = message;
  if (!Array.isArray(content) || !Array.isArray(source)) {
    return [message];
  }
  const texts = [...content.keys()].filter((i) => asOptionalRecord(content[i])?.type === "text");
  const replies = texts.filter((i) => asOptionalRecord(source[i])?.type === "text");
  if (texts.length < 2 || replies.length === texts.length) {
    return [message];
  }
  const meta = asOptionalRecord(message["__openclaw"]);
  const messages: Message[] = [];
  for (const [index, block] of content.entries()) {
    const id = `${String(meta?.id)}:${index}`;
    messages.push(
      index === (replies[0] ?? texts[0])
        ? { ...message, content: [block] }
        : { ...rest, content: [block], __openclaw: { ...meta, id, externalId: id } },
    );
  }
  return messages;
}

export async function resolveClaudeCliHistorySource(
  params: ClaudeCliHistoryParams,
): Promise<readonly [filePath: string, cacheKey: string, byteLength: number] | undefined> {
  const candidate = await resolveClaudeCliSessionFilePathAsync(params);
  if (!candidate) {
    return undefined;
  }
  try {
    const filePath = await fs.promises.realpath(candidate);
    const stats = await fs.promises.stat(filePath);
    const sourceFingerprint = [stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(
      ":",
    );
    const cacheKey = JSON.stringify([
      filePath,
      sourceFingerprint,
      params.cliSessionId,
      params.localSessionId?.trim() || null,
      normalizeCliSessionReseedReceipt(params.reseedReceipt),
      ...(params.throughCheckpointId ? [params.throughCheckpointId] : []),
    ]);
    return [filePath, cacheKey, stats.size];
  } catch {
    return undefined;
  }
}

export async function visitClaudeCliSessionEntries(
  filePath: string,
  params: ClaudeCliHistoryParams & { abortSignal?: AbortSignal },
  visit: (message: Message, responseId?: string) => void,
  byteLength?: number,
): Promise<boolean> {
  const toolNames = new Map<string, string>();
  const reseedState = createClaudeReseedImportState(params);
  let finalSourceSendId: unknown;
  let sourceReplyDelivered = false;
  let turnExternalId: unknown;
  return visitClaudeCliProjectEntries(
    filePath,
    params.throughCheckpointId,
    (decoded, lineNumber, lineChars) => {
      let messages: Message[] = [];
      try {
        let entry =
          lineChars > OVERSIZED_JSONL_LINE_CHARS ? projectOversizedClaudeEntry(decoded) : decoded;
        if (!entry) {
          return;
        }
        const content = entry.message?.content;
        const continuesTurn =
          entry.isSidechain === true ||
          entry.isCompactSummary === true ||
          entry.isVisibleInTranscriptOnly === true ||
          "sourceToolUseID" in entry ||
          (Array.isArray(content) &&
            content.some((block) => asOptionalRecord(block)?.type === "tool_result"));
        if (entry.type === "user" && !continuesTurn) {
          turnExternalId = entry.uuid;
          finalSourceSendId = undefined;
          sourceReplyDelivered = false;
        }
        if (entry.isSidechain !== true) {
          const nativeContent = decoded.message?.content;
          const blocks: unknown[] = Array.isArray(nativeContent) ? nativeContent : [];
          let visibleFrom = 0;
          for (const [index, value] of blocks.entries()) {
            const block = asOptionalRecord(value);
            if (block && isClaudeToolUseBlockType(block.type)) {
              if (sourceReplyDelivered) {
                visibleFrom = index;
              }
              finalSourceSendId = readFinalSourceSendId(block);
              sourceReplyDelivered = false;
            } else if (block?.type === "tool_result") {
              if (block.tool_use_id !== finalSourceSendId) {
                finalSourceSendId = undefined;
              }
              sourceReplyDelivered = finalSourceSendId !== undefined && isSourceReplyReceipt(block);
            }
          }
          if (sourceReplyDelivered && entry.type === "assistant") {
            return;
          }
          if (visibleFrom > 0 && entry === decoded) {
            entry = {
              ...decoded,
              message: { ...decoded.message, content: blocks.slice(visibleFrom) },
            };
          }
        }
        const parsedMessage = parseClaudeCliHistoryEntry(
          entry,
          params.cliSessionId,
          lineNumber,
          toolNames,
          { reseedMode: "recover", reseedState },
        );
        const meta = asOptionalRecord(parsedMessage?.["__openclaw"]);
        if (meta && lineChars > OVERSIZED_JSONL_LINE_CHARS) {
          const key = readOversizedImageTurnKey(decoded);
          if (key) {
            meta.cliImageTurnKey = key;
          }
        }
        if (meta && typeof turnExternalId === "string") {
          meta.turnExternalId = turnExternalId;
        }
        messages = parsedMessage ? splitProgressUpdates(parsedMessage, entry.message?.content) : [];
      } catch {}
      for (const message of messages) {
        visit(
          message,
          decoded.type === "assistant" && typeof decoded.message?.id === "string"
            ? decoded.message.id
            : undefined,
        );
      }
    },
    byteLength,
    params.abortSignal,
  );
}

export async function visitClaudeCliSessionMessages(
  filePath: string,
  params: ClaudeCliHistoryParams,
  visit: (message: Message, responseId?: string) => void,
  byteLength?: number,
): Promise<boolean> {
  const messages: Message[] = [];
  let previousResponseId: string | undefined;
  const complete = await visitClaudeCliSessionEntries(
    filePath,
    params,
    (message, responseId) => {
      appendCoalescedClaudeCliToolMessage(messages, message);
      if (messages.length > 1) {
        visit(redactClaudeCliHistoryMessage(messages.shift()!), previousResponseId);
      }
      previousResponseId = responseId;
    },
    byteLength,
  );
  if (complete) {
    for (const message of messages) {
      visit(redactClaudeCliHistoryMessage(message), previousResponseId);
    }
  }
  return complete;
}
