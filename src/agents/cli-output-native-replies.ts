import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readClaudeReplyContent } from "./cli-output-claude-content.js";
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
  let lastRecorded: { cliSessionId: string; externalId: string; text: string } | undefined;
  const ids = new Set<string>();
  const response = new Map<string, { text: string; thinking: boolean }>();
  let canCoverResponse = true;
  const resetResponse = () => {
    response.clear();
    canCoverResponse = true;
  };
  const startSegment = () => {
    hookEligible = false;
    lastRecorded = undefined;
    ids.clear();
    textStart = textLength();
  };
  const start = (id: unknown) => {
    if (typeof id !== "string" || id !== messageId) {
      startSegment();
      resetResponse();
      messageId = typeof id === "string" ? id : undefined;
    }
  };
  return {
    start,
    startSegment,
    flushCommentary(visibleLength: number, matchText?: string) {
      textStart = Math.min(textStart, visibleLength);
      const recorded = lastRecorded;
      lastRecorded = undefined;
      if (!recorded) {
        return undefined;
      }
      if (matchText !== undefined && matchText.trim() !== recorded.text.trim()) {
        return undefined;
      }
      return { cliSessionId: recorded.cliSessionId, externalId: recorded.externalId };
    },
    coveredByResult(text: string, checkpointId: string | undefined) {
      if (
        !canCoverResponse ||
        !messageId ||
        !checkpointId ||
        !text ||
        !response.size ||
        (response.size === 1 && response.has(checkpointId))
      ) {
        return undefined;
      }
      const parts = [...response];
      const last = parts.at(-1);
      const whole = parts
        .map(([, part]) => part.text)
        .join("")
        .trimEnd();
      const matched =
        whole === text ? parts : last && last[1].text.trimEnd() === text ? [last] : [];
      const covered: [string, string][] = [];
      for (const [id, part] of matched) {
        if (!part.thinking) {
          covered.push([id, part.text]);
        }
      }
      return covered.length ? covered : undefined;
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
      if (toolUse) {
        if (response.size) {
          callbacks.onNativeReplyPhase?.([...response.keys()], "commentary");
        }
        resetResponse();
      }
      if (!sessionId || !externalId) {
        canCoverResponse = false;
        return false;
      }
      const source = readClaudeReplyContent(content);
      const raw = Array.isArray(content) && !isClaudeSyntheticNoResponse(record) ? source.text : "";
      const text = claudeVisibleText(raw);
      if (!text) {
        canCoverResponse &&= endsAtTool || (source.supported && source.thinking && !source.text);
        return false;
      }
      const recordedAt =
        typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
      const sourceText = text + raw.slice(raw.trimEnd().length);
      callbacks.onNativeReply?.({
        text,
        cliSessionId: sessionId,
        externalId,
        timestamp: Number.isFinite(recordedAt) ? recordedAt : Date.now(),
        ...(endsAtTool && { phase: "commentary" as const }),
        ...(line !== undefined && {
          line,
          sourceText,
          ...(typeof id === "string" && { messageId: id }),
        }),
      });
      if (!endsAtTool) {
        canCoverResponse &&= source.supported && source.text === sourceText;
        response.set(externalId, { text: sourceText, thinking: source.thinking });
      }
      lastRecorded = { cliSessionId: sessionId, externalId, text: sourceText };
      if (callbacks.onNativeReplyRejected) {
        ids.add(externalId);
      }
      return raw;
    },
    reject(text: string) {
      rejectedAt = textStart;
      hookEligible = false;
      lastRecorded = undefined;
      for (const id of ids) {
        callbacks.onNativeReplyRejected?.(id);
      }
      ids.clear();
      return text.slice(0, textStart);
    },
  };
}
