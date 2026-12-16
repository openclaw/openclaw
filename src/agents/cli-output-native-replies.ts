import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CliNativeReply, CliNativeReplyCallbacks } from "./cli-output-contracts.js";
import { claudeVisibleText } from "./cli-output-events.js";
import {
  isClaudeStopHookEligibleReason,
  isClaudeStopHookFeedbackRecord,
  isClaudeStopHookNotification,
  isClaudeSubagentRecord,
  isClaudeSyntheticNoResponse,
} from "./cli-output-records.js";

export function createClaudeNativeReplies(
  callbacks: CliNativeReplyCallbacks,
  textLength: () => number,
) {
  let messageId: string | undefined;
  let textStart = 0;
  let rejectedAt: number | undefined;
  let hookEligible = false;
  const replies = new Map<string, { reply: CliNativeReply; sourceText: string }>();
  let segmentHasReplies = false;
  const startSegment = () => {
    hookEligible = false;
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
    acceptHeldAnswer(text: string) {
      const candidates = [...replies.values()];
      const acceptedText = candidates.reduce(
        (current, { sourceText }) =>
          sourceText.startsWith(current) ? sourceText : current + sourceText,
        "",
      );
      if (acceptedText.trim() !== text.trim()) {
        return;
      }
      for (const { reply } of candidates) {
        callbacks.onNativeReply?.({ ...reply, heldAnswer: true });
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
        return segmentHasReplies || textLength() > textStart ? "refused" : "boundary";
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
      const raw =
        Array.isArray(content) && !isClaudeSyntheticNoResponse(record)
          ? content
              .flatMap((block) =>
                isRecord(block) && block.type === "text" && typeof block.text === "string"
                  ? [block.text]
                  : [],
              )
              .join("")
          : "";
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
      if (callbacks.onNativeReply || callbacks.onNativeReplyRejected) {
        if (!segmentHasReplies) {
          replies.clear();
          segmentHasReplies = true;
        }
        replies.set(externalId, { reply, sourceText });
      }
      return raw;
    },
    reject(text: string) {
      rejectedAt = textStart;
      hookEligible = false;
      if (segmentHasReplies) {
        for (const id of replies.keys()) {
          callbacks.onNativeReplyRejected?.(id);
        }
      }
      replies.clear();
      segmentHasReplies = false;
      return text.slice(0, textStart);
    },
  };
}
