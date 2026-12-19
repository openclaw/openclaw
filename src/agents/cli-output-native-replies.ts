import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AssistantPhase } from "../shared/chat-message-content.js";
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
  const responseIds = new Set<string>();
  let responseStopReason: string | undefined;
  let responseHasTools = false;
  let responseHasText = false;
  let resultScopeAmbiguous = false;
  let responseAborted = false;
  let responsePhase: AssistantPhase | undefined;
  const setPhase = (phase: AssistantPhase, acceptedIds?: readonly string[]) => {
    if (responsePhase === phase) {
      return undefined;
    }
    responsePhase = phase;
    if (!responseIds.size) {
      return undefined;
    }
    const externalIds = acceptedIds ?? [...responseIds];
    callbacks.onNativeReplyPhase?.(externalIds, phase);
    return externalIds.at(-1);
  };
  const startSegment = () => {
    hookEligible = false;
    ids.clear();
    textStart = textLength();
  };
  const resetResponse = () => {
    responseIds.clear();
    responseStopReason = undefined;
    responseHasTools = false;
    responseHasText = false;
    responseAborted = false;
    responsePhase = undefined;
  };
  const start = (id: unknown) => {
    if (typeof id !== "string" || id !== messageId) {
      if (messageId && !responseAborted) {
        if (responseStopReason === "tool_use" || (responseHasTools && !responseStopReason)) {
          setPhase("commentary");
        } else if (responseHasText) {
          resultScopeAmbiguous = true;
        }
      }
      resetResponse();
      startSegment();
      messageId = typeof id === "string" ? id : undefined;
    }
  };
  const completeResponse = (reason: unknown) => {
    if (typeof reason !== "string") {
      return;
    }
    responseStopReason = reason;
    hookEligible = isClaudeStopHookEligibleReason(reason);
    if (reason === "tool_use" && !responseAborted) {
      setPhase("commentary");
    }
  };
  return {
    startSegment,
    startToolSegment() {
      responseHasTools = true;
      if (!responseAborted) {
        setPhase("commentary");
      }
      responseIds.clear();
      responsePhase = undefined;
      startSegment();
    },
    reset() {
      resetResponse();
      messageId = undefined;
      startSegment();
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
        completeResponse(isRecord(event.delta) ? event.delta.stop_reason : undefined);
      } else if (record.type === "assistant" && isRecord(record.message)) {
        completeResponse(record.message.stop_reason);
      }
      if (hookEligible && isClaudeStopHookFeedbackRecord(record)) {
        return ids.size > 0 || textLength() > textStart ? "refused" : "boundary";
      }
      return isClaudeStopHookNotification(record) ? "boundary" : undefined;
    },
    complete(record: Record<string, unknown>, successful: boolean) {
      if (
        !successful ||
        record.subtype !== "success" ||
        record.is_error === true ||
        isClaudeSubagentRecord(record) ||
        responseAborted ||
        resultScopeAmbiguous ||
        (record.terminal_reason !== undefined && record.terminal_reason !== "completed")
      ) {
        return undefined;
      }
      const nativeReplyIds = [...responseIds];
      const finalNativeReplyId = setPhase("final_answer", nativeReplyIds);
      return { messageId, nativeReplyIds, finalNativeReplyId };
    },
    record(
      record: Record<string, unknown>,
      sessionId: string | undefined,
      externalId: string | undefined,
      line?: number,
    ) {
      if (!isRecord(record.message) || isClaudeSubagentRecord(record)) {
        return false;
      }
      if (Array.isArray(record.supersedes)) {
        for (const id of record.supersedes) {
          if (typeof id === "string") {
            callbacks.onNativeReplyRejected?.(id);
            ids.delete(id);
            responseIds.delete(id);
          }
        }
      }
      if (messageId === undefined && typeof record.message.id === "string") {
        messageId = record.message.id;
      } else {
        start(record.message.id);
      }
      responseAborted ||= record.aborted === true;
      const { content, id } = record.message;
      let raw = "";
      if (Array.isArray(content) && !isClaudeSyntheticNoResponse(record)) {
        for (const block of content) {
          if (!isRecord(block)) {
            continue;
          }
          responseHasTools ||= isClaudeToolUseBlockType(block.type);
          if (block.type === "text" && typeof block.text === "string") {
            raw += block.text;
          }
        }
      }
      responseHasText ||= Boolean(raw);
      const text = claudeVisibleText(raw);
      if (!text || !sessionId || !externalId) {
        return false;
      }
      const recordedAt =
        typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
      callbacks.onNativeReply?.({
        text,
        cliSessionId: sessionId,
        externalId,
        timestamp: Number.isFinite(recordedAt) ? recordedAt : Date.now(),
        ...(record.aborted === true && { aborted: true }),
        ...(responsePhase && { phase: responsePhase }),
        ...(line !== undefined && {
          line,
          sourceText: text + raw.slice(raw.trimEnd().length),
          ...(typeof id === "string" && { messageId: id }),
        }),
      });
      responseIds.add(externalId);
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
      resetResponse();
      return text.slice(0, textStart);
    },
  };
}
