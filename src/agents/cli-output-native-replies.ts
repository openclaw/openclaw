import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CliNativeReply, CliNativeReplyCallbacks } from "./cli-output-contracts.js";
import { claudeVisibleText } from "./cli-output-events.js";
import {
  isClaudeStopHookEligibleReason,
  isClaudeStopHookFeedbackRecord,
  isClaudeStopHookNotification,
  isClaudeSubagentRecord,
  isClaudeSyntheticNoResponse,
  isClaudeToolUseBlockType,
} from "./cli-output-records.js";

export function createClaudeNativeReplies(
  callbacks: CliNativeReplyCallbacks,
  textLength: () => number,
) {
  let messageId: string | undefined;
  let textStart = 0;
  let rejectedAt: number | undefined;
  let hookEligible = false;
  const ids = new Set<string>();
  const replies = new Map<string, { reply: CliNativeReply; sourceText: string }>();
  let segmentHasReplies = false;
  const startSegment = () => {
    hookEligible = false;
    ids.clear();
    segmentHasReplies = false;
    textStart = textLength();
  };
  const start = (id: unknown) => {
    if (typeof id !== "string" || id !== messageId) {
      startSegment();
      messageId = typeof id === "string" ? id : undefined;
    }
  };
  return {
    start,
    startSegment,
    reset() {
      replies.clear();
      start(undefined);
    },
    observeVisibleText() {
      if (!segmentHasReplies && replies.size) {
        replies.clear();
      }
    },
    markCommentary(exceptExternalId?: string) {
      for (const candidate of replies.values()) {
        if (candidate.reply.externalId !== exceptExternalId && !candidate.reply.commentary) {
          candidate.reply = { ...candidate.reply, commentary: true };
          callbacks.onNativeReply?.(candidate.reply);
        }
      }
      if (exceptExternalId !== undefined) {
        for (const id of replies.keys()) {
          if (id !== exceptExternalId) {
            replies.delete(id);
          }
        }
      }
    },
    acceptHeldAnswer(text: string) {
      const candidates = [...replies.values()];
      if (!candidates.some(({ reply }) => reply.commentary)) {
        return;
      }
      const acceptedText = candidates.reduce(
        (current, { sourceText }) =>
          sourceText.startsWith(current) ? sourceText : current + sourceText,
        "",
      );
      if (
        acceptedText.trim() !== text.trim() &&
        candidates.at(-1)?.reply.text.trim() !== text.trim()
      ) {
        return;
      }
      for (const candidate of candidates) {
        if (candidate.reply.commentary) {
          candidate.reply = { ...candidate.reply, commentary: false };
          callbacks.onNativeReply?.(candidate.reply);
        }
      }
    },
    flushCommentary(visibleLength: number) {
      textStart = Math.min(textStart, visibleLength);
    },
    get rejectedAt() {
      return rejectedAt;
    },
    observe(record: Record<string, unknown>): "refused" | "boundary" | undefined {
      if (isClaudeSubagentRecord(record)) {
        return undefined;
      }
      const event = record.type === "stream_event" && isRecord(record.event) ? record.event : {};
      if (event.type === "message_start") {
        start(isRecord(event.message) ? event.message.id : undefined);
      } else if (event.type === "message_delta") {
        const reason = isRecord(event.delta) ? event.delta.stop_reason : undefined;
        hookEligible = isClaudeStopHookEligibleReason(reason);
      }
      if (hookEligible && isClaudeStopHookFeedbackRecord(record)) {
        return ids.size > 0 || textLength() > textStart ? "refused" : "boundary";
      }
      return isClaudeStopHookNotification(record) ? "boundary" : undefined;
    },
    record(
      record: Record<string, unknown>,
      sessionId: string | undefined,
      externalId: string | undefined,
      line?: number,
    ) {
      if (!isRecord(record.message)) {
        return false;
      }
      if (messageId === undefined && typeof record.message.id === "string") {
        messageId = record.message.id;
      } else {
        start(record.message.id);
      }
      if (!sessionId || !externalId) {
        return false;
      }
      const { content, id } = record.message;
      let raw = "";
      let segmentText = "";
      if (Array.isArray(content) && !isClaudeSyntheticNoResponse(record)) {
        for (const block of content) {
          if (!isRecord(block)) {
            continue;
          }
          if (isClaudeToolUseBlockType(block.type)) {
            segmentText = "";
          } else if (block.type === "text" && typeof block.text === "string") {
            raw += block.text;
            segmentText += block.text;
          }
        }
      }
      const text = claudeVisibleText(raw);
      if (!text) {
        return false;
      }
      const recordedAt =
        typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
      const sourceText = text + raw.slice(raw.trimEnd().length);
      const reply: CliNativeReply = {
        text,
        cliSessionId: sessionId,
        externalId,
        timestamp: Number.isFinite(recordedAt) ? recordedAt : Date.now(),
        ...(line !== undefined && {
          line,
          sourceText,
          ...(typeof id === "string" && { messageId: id }),
        }),
      };
      callbacks.onNativeReply?.(reply);
      if (callbacks.onNativeReplyRejected) {
        ids.add(externalId);
      }
      if (callbacks.onNativeReply || callbacks.onNativeReplyRejected) {
        if (!segmentHasReplies) {
          replies.clear();
          segmentHasReplies = true;
        }
        replies.set(externalId, {
          reply,
          sourceText:
            claudeVisibleText(segmentText) + segmentText.slice(segmentText.trimEnd().length),
        });
      }
      return raw;
    },
    reject(text: string) {
      rejectedAt = textStart;
      hookEligible = false;
      for (const id of ids) {
        callbacks.onNativeReplyRejected?.(id);
      }
      ids.clear();
      replies.clear();
      segmentHasReplies = false;
      return text.slice(0, textStart);
    },
  };
}
