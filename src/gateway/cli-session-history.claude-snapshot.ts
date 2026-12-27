import fs from "node:fs";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readCliImageTurnContext } from "../agents/cli-image-turn-correlation.js";
import { readClaudeReplyContent } from "../agents/cli-output-claude-content.js";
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
import type {
  ClaudeCliProjectEntry,
  ClaudeHistoryPosition,
} from "./cli-session-history.claude.types.js";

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

export type ClaudeHistoryCheckpoint = {
  position: ClaudeHistoryPosition;
  entryId: string;
  toolNames: Map<string, string>;
  toolNameCount: number;
  finalSourceSendId: unknown;
  sourceReplyDelivered: boolean;
  turnExternalId: unknown;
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

export class ClaudeHistoryRewrittenError extends Error {}

export async function resolveClaudeCliHistorySource(
  params: ClaudeCliHistoryParams,
): Promise<
  readonly [filePath: string, cacheKey: string, byteLength: number, appendKey: string] | undefined
> {
  const candidate = await resolveClaudeCliSessionFilePathAsync(params);
  if (!candidate) {
    return undefined;
  }
  try {
    const filePath = await fs.promises.realpath(candidate);
    const stats = await fs.promises.stat(filePath);
    const appendKey = JSON.stringify([
      filePath,
      stats.dev,
      stats.ino,
      params.cliSessionId,
      params.localSessionId?.trim() || null,
      normalizeCliSessionReseedReceipt(params.reseedReceipt),
      ...(params.throughCheckpointId ? [params.throughCheckpointId] : []),
    ]);
    const cacheKey = JSON.stringify([appendKey, stats.size, stats.mtimeMs, stats.ctimeMs]);
    return [filePath, cacheKey, stats.size, appendKey];
  } catch {
    return undefined;
  }
}

export async function visitClaudeCliSessionMessages(
  filePath: string,
  params: ClaudeCliHistoryParams,
  visit: (message: Message, responseId?: string) => void,
  byteLength?: number,
  resume?: ClaudeHistoryCheckpoint,
  onCheckpoint?: (checkpoint: ClaudeHistoryCheckpoint) => void,
): Promise<boolean> {
  const messages: Message[] = [];
  const position = { offset: 0, lines: 0, ...resume?.position };
  const toolNames = new Map([...(resume?.toolNames ?? [])].slice(0, resume?.toolNameCount));
  const reseedState = createClaudeReseedImportState(params);
  reseedState.inspectedFirstUser = resume !== undefined;
  let previousResponseId: string | undefined;
  let { finalSourceSendId, sourceReplyDelivered, turnExternalId } = resume ?? {
    finalSourceSendId: undefined,
    sourceReplyDelivered: false,
    turnExternalId: undefined,
  };
  let resumed = resume === undefined;
  const complete = await visitClaudeCliProjectEntries(
    filePath,
    params.throughCheckpointId,
    (decoded, lineNumber, lineChars) => {
      if (
        resume &&
        !resumed &&
        (decoded.uuid !== resume.entryId || lineNumber !== resume.position.lines + 1)
      ) {
        throw new ClaudeHistoryRewrittenError();
      }
      resumed = true;
      const before = {
        toolNameCount: toolNames.size,
        finalSourceSendId,
        sourceReplyDelivered,
        turnExternalId,
      };
      const pastFirstUser = reseedState.inspectedFirstUser;
      let parsedMessage: Message | null = null;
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
        parsedMessage = parseClaudeCliHistoryEntry(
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
      } catch {}
      if (parsedMessage) {
        appendCoalescedClaudeCliToolMessage(messages, parsedMessage);
        if (messages.length > 1) {
          visit(redactClaudeCliHistoryMessage(messages.shift()!), previousResponseId);
        }
        if (
          onCheckpoint &&
          messages[0] === parsedMessage &&
          typeof decoded.uuid === "string" &&
          lineNumber === position.lines + 1 &&
          pastFirstUser &&
          (decoded.type === "user" || !readClaudeReplyContent(decoded.message?.content).supported)
        ) {
          onCheckpoint({ position: { ...position }, entryId: decoded.uuid, toolNames, ...before });
        }
        previousResponseId =
          decoded.type === "assistant" && typeof decoded.message?.id === "string"
            ? decoded.message.id
            : undefined;
      }
    },
    byteLength,
    position,
  );
  if (!resumed) {
    throw new ClaudeHistoryRewrittenError();
  }
  if (complete) {
    for (const message of messages) {
      visit(redactClaudeCliHistoryMessage(message), previousResponseId);
    }
  }
  return complete;
}
