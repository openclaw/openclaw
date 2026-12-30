import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isPendingBackgroundResultMessage } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { isIntermediateAssistantTranscriptMessage } from "../../agents/embedded-agent-runner/message-visibility.js";
import {
  extractAssistantPhaseText,
  isAssistantTextContentBlockType,
  prepareAssistantTranscriptText,
} from "../../shared/chat-message-content.js";
import {
  isExcludedFromModelReplay,
  isStoppedPartialMessage,
} from "../../shared/transcript-only-openclaw-assistant.js";

export const DEFAULT_REPLAY_MAX_MESSAGES = 6;
const MAX_TRAILING_REPLY_TEXT_BYTES = 24_000;
const MAX_TRAILING_REPLY_CANDIDATES = 24;

type SessionRecord = {
  type?: unknown;
  id?: unknown;
  parentId?: unknown;
  timestamp?: unknown;
  message?: { role?: unknown };
};
type KeptParsedRecord = { role: "user" | "assistant"; record: unknown };

function isValidReplayTimestamp(value: unknown): boolean {
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  return typeof value === "string" && value.trim().length > 0;
}

export function replayableTranscriptRole(value: unknown): "user" | "assistant" | undefined {
  const record = value as SessionRecord | null;
  if (
    !record ||
    record.type !== "message" ||
    typeof record.id !== "string" ||
    record.id.trim().length === 0 ||
    !isValidReplayTimestamp(record.timestamp) ||
    !(
      record.parentId === null ||
      record.parentId === undefined ||
      typeof record.parentId === "string"
    )
  ) {
    return undefined;
  }
  const role = record.message?.role;
  return role === "user" || role === "assistant" ? role : undefined;
}

export function selectRecentUserAssistantReplayRecords(records: readonly unknown[]): unknown[] {
  const kept: KeptParsedRecord[] = [];
  for (const record of records) {
    const role = replayableTranscriptRole(record);
    if (role) {
      kept.push({ role, record });
    }
  }
  let startIdx = Math.max(0, kept.length - DEFAULT_REPLAY_MAX_MESSAGES);
  while (startIdx < kept.length && kept[startIdx]?.role === "assistant") {
    startIdx += 1;
  }
  const tail: KeptParsedRecord[] = [];
  for (const entry of kept.slice(startIdx)) {
    const lastIdx = tail.length - 1;
    if (lastIdx >= 0 && tail[lastIdx]?.role === entry.role) {
      tail[lastIdx] = entry;
      continue;
    }
    tail.push(entry);
  }
  return tail.map((entry) => entry.record);
}

function finishedReplyBytes(message: Record<string, unknown> | undefined): number | undefined {
  if (
    !message ||
    message.excludeFromContext === true ||
    message.endTurn === false ||
    message.stopReason === "error" ||
    message.stopReason === "aborted" ||
    message.stopReason === "toolUse" ||
    isStoppedPartialMessage(message) ||
    isIntermediateAssistantTranscriptMessage(message) ||
    !prepareAssistantTranscriptText(message, extractAssistantPhaseText(message))?.trim()
  ) {
    return undefined;
  }
  let bytes = 0;
  const { content } = message;
  for (const value of Array.isArray(content) ? content : [{ type: "text", text: content }]) {
    const block = asOptionalRecord(value);
    if (isAssistantTextContentBlockType(block?.type) && typeof block?.text === "string") {
      bytes += Buffer.byteLength(block.text);
    } else if (
      block?.type !== "thinking" &&
      block?.type !== "reasoning" &&
      block?.type !== "redacted_thinking"
    ) {
      return undefined;
    }
  }
  return bytes;
}

export function isOmittedFromModelReplay(message: unknown): boolean {
  return isPendingBackgroundResultMessage(message) || isExcludedFromModelReplay(message);
}

export function selectTrailingAssistantReplies(
  records: readonly unknown[],
  readEvent: (record: unknown) => unknown,
): unknown[] {
  const replies: SessionRecord[] = [];
  let bytes = 0;
  let examined = 0;
  for (const value of records.toReversed()) {
    const record = value as SessionRecord | null;
    if (record?.type !== "message") {
      continue;
    }
    const message =
      replies.length < DEFAULT_REPLAY_MAX_MESSAGES &&
      examined < MAX_TRAILING_REPLY_CANDIDATES &&
      replayableTranscriptRole(record) === "assistant"
        ? asOptionalRecord(asOptionalRecord(readEvent(record))?.message)
        : undefined;
    if (isPendingBackgroundResultMessage(message)) {
      continue;
    }
    examined += 1;
    if (isOmittedFromModelReplay(message)) {
      continue;
    }
    const replyBytes = finishedReplyBytes(message);
    bytes += replyBytes ?? 0;
    if (replyBytes === undefined || bytes > MAX_TRAILING_REPLY_TEXT_BYTES) {
      return replies.slice(replies.findLastIndex((reply) => reply.id === record.id) + 1);
    }
    replies.unshift(record);
  }
  return replies;
}
