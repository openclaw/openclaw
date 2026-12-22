import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CliNativeReplyCallbacks } from "./cli-output-contracts.js";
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
      const { content, id } = record.message;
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
      callbacks.onNativeReply?.({
        text,
        cliSessionId: sessionId,
        externalId,
        timestamp: Number.isFinite(recordedAt) ? recordedAt : Date.now(),
        ...(endsAtTool && { phase: "commentary" as const }),
        ...(line !== undefined && {
          line,
          sourceText: text + raw.slice(raw.trimEnd().length),
          ...(typeof id === "string" && { messageId: id }),
        }),
      });
      if (!endsAtTool) {
        responseIds.push(externalId);
      }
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
