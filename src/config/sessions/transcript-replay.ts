import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isPendingBackgroundResultMessage } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { isIntermediateAssistantTranscriptMessage } from "../../agents/embedded-agent-runner/message-visibility.js";
import {
  extractAssistantPhaseText,
  isAssistantTextContentBlockType,
  prepareAssistantTranscriptText,
} from "../../shared/chat-message-content.js";
import { isStoppedPartialMessage } from "../../shared/transcript-only-openclaw-assistant.js";

export const DEFAULT_REPLAY_MAX_MESSAGES = 6;
/** Counts visible text only, so long reasoning does not drop the short question it led to. */
const MAX_TRAILING_REPLY_TEXT_BYTES = 24_000;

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

/** The visible text of a finished assistant reply; undefined for any other assistant message. */
function finishedReplyText(message: Record<string, unknown> | undefined): string | undefined {
  if (
    !message ||
    message.excludeFromContext === true ||
    message.endTurn === false ||
    message.stopReason === "error" ||
    message.stopReason === "aborted" ||
    message.stopReason === "toolUse" ||
    isStoppedPartialMessage(message) ||
    isIntermediateAssistantTranscriptMessage(message) ||
    (Array.isArray(message.content) &&
      !message.content.every((block) => {
        const type = asOptionalRecord(block)?.type;
        return (
          isAssistantTextContentBlockType(type) ||
          type === "thinking" ||
          type === "reasoning" ||
          type === "redacted_thinking"
        );
      }))
  ) {
    return undefined;
  }
  const text = prepareAssistantTranscriptText(message, extractAssistantPhaseText(message));
  return text?.trim() ? text : undefined;
}

/**
 * The finished assistant replies that close the records, oldest first. Stops at any other message,
 * but skips background results that still wait for their place, because the model never sees them.
 * The records may lack message content, so readEvent supplies it. Background results placed
 * together share one entry ID, so either all of them stay or none.
 */
export function selectTrailingAssistantReplies(
  records: readonly unknown[],
  readEvent: (record: unknown) => unknown,
): unknown[] {
  const replies: SessionRecord[] = [];
  let bytes = 0;
  for (const value of records.toReversed()) {
    const record = value as SessionRecord | null;
    if (record?.type !== "message") {
      continue;
    }
    const message =
      replies.length < DEFAULT_REPLAY_MAX_MESSAGES &&
      replayableTranscriptRole(record) === "assistant"
        ? asOptionalRecord(asOptionalRecord(readEvent(record))?.message)
        : undefined;
    if (isPendingBackgroundResultMessage(message)) {
      continue;
    }
    const text = finishedReplyText(message);
    bytes += text ? Buffer.byteLength(text) : 0;
    if (!text || bytes > MAX_TRAILING_REPLY_TEXT_BYTES) {
      return replies.slice(replies.findLastIndex((reply) => reply.id === record.id) + 1);
    }
    replies.unshift(record);
  }
  return replies;
}
