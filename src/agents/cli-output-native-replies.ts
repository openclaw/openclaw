import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CliNativeReply, CliNativeReplyCallbacks } from "./cli-output-contracts.js";
import { claudeVisibleText } from "./cli-output-events.js";
import { isClaudeSyntheticNoResponse } from "./cli-output-records.js";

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
  let afterRejection = false;
  const ids = new Set<string>();
  const start = (id: unknown) => {
    if (typeof id !== "string" || id !== messageId) {
      ids.clear();
      textStart = textLength();
      messageId = typeof id === "string" ? id : undefined;
    }
  };
  return {
    start,
    flushCommentary(visibleLength: number) {
      textStart = Math.min(textStart, visibleLength);
    },
    get afterRejection() {
      return afterRejection;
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
      if (!sessionId || !externalId) {
        return false;
      }
      const reply = claudeNativeReply(record, sessionId, externalId);
      if (!reply) {
        return false;
      }
      callbacks.onNativeReply?.(reply);
      if (callbacks.onNativeReplyRejected) {
        ids.add(externalId);
      }
      return true;
    },
    reject(text: string) {
      afterRejection = true;
      for (const id of ids) {
        callbacks.onNativeReplyRejected?.(id);
      }
      ids.clear();
      return text.slice(0, textStart);
    },
  };
}
