import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CliNativeReplyCallbacks } from "./cli-output-contracts.js";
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
  let hasUndatedText = false;
  const ids = new Set<string>();
  const startSegment = () => {
    hookEligible = false;
    ids.clear();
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
    flushCommentary(visibleLength: number) {
      textStart = Math.min(textStart, visibleLength);
    },
    get hasUndatedText() {
      return hasUndatedText;
    },
    get rejectedAt() {
      return rejectedAt;
    },
    /**
     * Tracks the parent message and classifies Stop hook records. A blocking hook sends its
     * feedback as Claude's own input after an eligible reply, also on repeated blocks and
     * before a slower hook releases the notification. A warning sends only the
     * notification, which ends the reply segment without refusing the reply.
     */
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
      line: number,
      afterGap: boolean,
    ) {
      if (!isRecord(record.message)) {
        return false;
      }
      // Deltas can arrive before their first identified snapshot. Naming that
      // message must not move its boundary past the text already on screen.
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
      const undated = !Number.isFinite(recordedAt);
      hasUndatedText ||= undated;
      callbacks.onNativeReply?.({
        text,
        cliSessionId: sessionId,
        externalId,
        ...(undated ? { timestamp: Date.now(), receiptLine: line } : { timestamp: recordedAt }),
        ...(afterGap && {
          line,
          sourceText: text + raw.slice(raw.trimEnd().length),
          ...(typeof id === "string" && { messageId: id }),
        }),
      });
      if (callbacks.onNativeReplyRejected) {
        ids.add(externalId);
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
      return text.slice(0, textStart);
    },
  };
}
