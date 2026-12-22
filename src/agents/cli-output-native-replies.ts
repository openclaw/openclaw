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

/**
 * One completed Claude assistant record as a native reply. Thinking, tool blocks and the
 * synthetic no-response record are excluded. The record's own time keeps its canonical copy
 * at the native position between the tool records around it.
 */
function claudeNativeReply(
  record: Record<string, unknown>,
  cliSessionId: string,
  externalId: string,
): CliNativeReply | undefined {
  const content = isRecord(record.message) ? record.message.content : undefined;
  const text =
    Array.isArray(content) && !isClaudeSyntheticNoResponse(record)
      ? claudeVisibleText(
          content
            .flatMap((block) =>
              isRecord(block) && block.type === "text" && typeof block.text === "string"
                ? [block.text]
                : [],
            )
            .join(""),
        )
      : "";
  const recordedAt =
    typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
  return text
    ? {
        text,
        cliSessionId,
        externalId,
        timestamp: Number.isFinite(recordedAt) ? recordedAt : Date.now(),
      }
    : undefined;
}

export function createClaudeNativeReplies(
  callbacks: CliNativeReplyCallbacks,
  textLength: () => number,
) {
  let messageId: string | undefined;
  let textStart = 0;
  let rejectedAt: number | undefined;
  let hookEligible = false;
  const ids = new Set<string>();
  const responseIds: string[] = [];
  const startSegment = () => {
    hookEligible = false;
    ids.clear();
    textStart = textLength();
  };
  const start = (id: unknown) => {
    if (typeof id !== "string" || id !== messageId) {
      startSegment();
      responseIds.length = 0;
      messageId = typeof id === "string" ? id : undefined;
    }
  };
  return {
    start,
    startSegment,
    flushCommentary(visibleLength: number) {
      textStart = Math.min(textStart, visibleLength);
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
      const { content } = record.message;
      const blocks = Array.isArray(content) ? content.filter(isRecord) : [];
      const toolUse = blocks.some((block) => isClaudeToolUseBlockType(block.type));
      const endsAtTool = isClaudeToolUseBlockType(
        blocks.findLast(
          (block) => isClaudeToolUseBlockType(block.type) || (block.type === "text" && block.text),
        )?.type,
      );
      if (toolUse && responseIds.length) {
        callbacks.onNativeReplyPhase?.(responseIds.splice(0), "commentary");
      }
      if (!sessionId || !externalId) {
        return false;
      }
      const reply = claudeNativeReply(record, sessionId, externalId);
      if (!reply) {
        return false;
      }
      if (endsAtTool) {
        reply.phase = "commentary";
      } else if (callbacks.onNativeReplyPhase) {
        responseIds.push(externalId);
      }
      callbacks.onNativeReply?.(reply);
      if (callbacks.onNativeReplyRejected) {
        ids.add(externalId);
      }
      return true;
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
