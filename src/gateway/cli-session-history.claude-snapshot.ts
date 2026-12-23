import fs from "node:fs";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readCliImageTurnContext } from "../agents/cli-image-turn-correlation.js";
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
import { isNativeToolResultMessage } from "./cli-session-history.merge-aggregates.js";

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

function isPostSendAcknowledgement(
  entry: ClaudeCliProjectEntry,
  lastMessageUuid: unknown,
  previous: Message | undefined,
): boolean {
  const content = entry.message?.content;
  if (
    entry.type !== "assistant" ||
    entry.message?.stop_reason !== "end_turn" ||
    typeof lastMessageUuid !== "string" ||
    entry.parentUuid !== lastMessageUuid ||
    !Array.isArray(content) ||
    content.length !== 1 ||
    content[0]?.type !== "text" ||
    content[0].text !== "No response requested."
  ) {
    return false;
  }
  const pair = previous?.content;
  if (!Array.isArray(pair) || pair.length !== 2) {
    return false;
  }
  const [call, result] = pair;
  return (
    call?.type === "toolcall" &&
    call.name === "mcp__openclaw__message" &&
    call.arguments?.action === "send" &&
    call.arguments.final !== false &&
    result?.type === "tool_result" &&
    result.is_error === false &&
    Array.isArray(result.content) &&
    result.content[0]?.type === "text" &&
    result.content[0].text ===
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

export async function visitClaudeCliSessionMessages(
  filePath: string,
  params: ClaudeCliHistoryParams,
  visit: (message: Message, responseId?: string) => void,
  byteLength?: number,
): Promise<boolean> {
  const messages: Message[] = [];
  const toolNames = new Map<string, string>();
  const reseedState = createClaudeReseedImportState(params);
  let heldResponseId: string | undefined;
  let lastMessageUuid: unknown;
  let turnExternalId: unknown;
  const complete = await visitClaudeCliProjectEntries(
    filePath,
    params.throughCheckpointId,
    (decoded, lineNumber, lineChars) => {
      let parsedMessage: Message | null = null;
      try {
        const entry =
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
        }
        if (isPostSendAcknowledgement(entry, lastMessageUuid, messages.at(-1))) {
          return;
        }
        parsedMessage = parseClaudeCliHistoryEntry(
          entry,
          params.cliSessionId,
          lineNumber,
          toolNames,
          { reseedMode: "recover", reseedState },
        );
        if (parsedMessage) {
          lastMessageUuid = entry.uuid;
        }
        const meta = asOptionalRecord(parsedMessage?.["__openclaw"]);
        if (meta && entry !== decoded) {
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
        const responseId =
          decoded.type === "assistant" && typeof decoded.message?.id === "string"
            ? decoded.message.id
            : undefined;
        const sameResponse = responseId !== undefined && responseId === heldResponseId;
        if (!sameResponse && !isNativeToolResultMessage(parsedMessage)) {
          for (const message of messages.splice(0, messages.length - 1)) {
            visit(redactClaudeCliHistoryMessage(message), heldResponseId);
          }
          heldResponseId = responseId;
        }
      }
    },
    byteLength,
  );
  if (complete) {
    for (const message of messages) {
      visit(redactClaudeCliHistoryMessage(message), heldResponseId);
    }
  }
  return complete;
}
