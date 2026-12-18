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
  let observedExternalId: string | undefined;
  let textStart = 0;
  let rejectedAt: number | undefined;
  let hookEligible = false;
  const ids = new Set<string>();
  const replies = new Map<
    string,
    { reply: CliNativeReply; messageId?: string; sourceText: string; preToolAnswerStart?: number }
  >();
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
      observedExternalId = undefined;
      start(undefined);
    },
    observeVisibleText(externalId?: string) {
      if (!segmentHasReplies) {
        const current = externalId ? replies.get(externalId) : undefined;
        replies.clear();
        if (externalId && current) {
          replies.set(externalId, current);
        }
      }
    },
    markCommentary(exceptExternalId?: string) {
      for (const candidate of replies.values()) {
        if (candidate.reply.externalId !== exceptExternalId && !candidate.reply.commentary) {
          candidate.reply = { ...candidate.reply, commentary: true };
          callbacks.onNativeReply?.(candidate.reply);
        }
      }
      if (exceptExternalId !== undefined && replies.get(exceptExternalId)?.sourceText.trim()) {
        for (const id of replies.keys()) {
          if (id !== exceptExternalId) {
            replies.delete(id);
          }
        }
      }
    },
    acceptHeldAnswer(text: string) {
      const candidates = [...replies.values()].filter(
        (candidate) =>
          messageId === undefined ||
          candidate.messageId === undefined ||
          candidate.messageId === messageId,
      );
      const accepted = text.trim();
      if (
        !candidates.some(
          ({ reply }) =>
            reply.commentary || (reply.answerStart !== undefined && reply.text.trim() === accepted),
        )
      ) {
        return;
      }
      const concatenated = candidates.map(({ sourceText }) => sourceText).join("");
      let matches = concatenated.trim() === accepted;
      if (!matches) {
        const fragments = candidates.map(({ sourceText }) => {
          const first = sourceText.trimStart();
          return {
            sourceText,
            first,
            cumulativeLength: accepted.startsWith(first)
              ? first.length
              : accepted === first.trimEnd()
                ? accepted.length
                : -1,
            followingMaximum: -1,
          };
        });
        let maximum = -1;
        for (const fragment of fragments.toReversed()) {
          fragment.followingMaximum = maximum;
          maximum = Math.max(maximum, fragment.cumulativeLength);
        }
        const concatenatedEnd = concatenated.trimEnd().length;
        let sourceOffset = 0;
        let lengths = new Set([0]);
        for (const { sourceText, first, cumulativeLength, followingMaximum } of fragments) {
          sourceOffset += sourceText.length;
          const next = new Set<number>();
          for (const length of lengths) {
            const fragment = length === 0 ? first : sourceText;
            const tail = fragment.trimEnd();
            if (accepted.startsWith(fragment, length)) {
              next.add(length + fragment.length);
            } else if (
              length + tail.length === accepted.length &&
              accepted.startsWith(tail, length)
            ) {
              next.add(accepted.length);
            }
            if (cumulativeLength >= length) {
              next.add(cumulativeLength);
            }
          }
          const suffix = concatenated.slice(sourceOffset, concatenatedEnd);
          for (const length of next) {
            if (length <= followingMaximum) {
              continue;
            }
            const remainder = length === 0 ? suffix.trimStart() : suffix;
            if (
              length + remainder.length === accepted.length &&
              accepted.startsWith(remainder, length)
            ) {
              matches = true;
              break;
            }
            next.delete(length);
          }
          if (matches) {
            break;
          }
          lengths = next;
          if (!lengths.size) {
            break;
          }
        }
        matches ||= lengths.has(accepted.length);
      }
      if (!matches) {
        const wholeAnswer = ({ reply }: (typeof candidates)[number]) =>
          reply.text.trim() === accepted;
        const preToolAnswer = ({ reply, preToolAnswerStart }: (typeof candidates)[number]) =>
          preToolAnswerStart !== undefined &&
          reply.text.slice(preToolAnswerStart).trim() === accepted;
        const current = candidates.filter(
          (candidate) => messageId !== undefined && candidate.messageId === messageId,
        );
        const observed = candidates.find(
          (candidate) =>
            candidate.reply.externalId === observedExternalId &&
            (wholeAnswer(candidate) || preToolAnswer(candidate)),
        );
        const candidate =
          observed ??
          current.find(wholeAnswer) ??
          current.find(preToolAnswer) ??
          candidates.find(wholeAnswer) ??
          candidates.find(preToolAnswer);
        if (candidate) {
          candidate.reply = {
            ...candidate.reply,
            commentary: false,
            answerStart: wholeAnswer(candidate)
              ? undefined
              : candidate.preToolAnswerStart || undefined,
          };
          callbacks.onNativeReply?.(candidate.reply);
        }
        return;
      }
      for (const candidate of candidates) {
        const wholeAnswer = candidate.reply.text.trim() === accepted;
        if (!candidate.sourceText.trim() && !wholeAnswer) {
          continue;
        }
        if (
          candidate.reply.commentary ||
          (candidate.reply.answerStart !== undefined && wholeAnswer)
        ) {
          candidate.reply = {
            ...candidate.reply,
            commentary: false,
            ...(wholeAnswer ? { answerStart: undefined } : {}),
          };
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
      let preToolText = "";
      if (Array.isArray(content) && !isClaudeSyntheticNoResponse(record)) {
        for (const block of content) {
          if (!isRecord(block)) {
            continue;
          }
          if (isClaudeToolUseBlockType(block.type)) {
            preToolText = claudeVisibleText(segmentText) || preToolText;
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
      const answerText = segmentText === raw ? text : claudeVisibleText(segmentText);
      const answerStart = text.length - answerText.length;
      const preToolAnswer = answerText ? "" : preToolText;
      const reply: CliNativeReply = {
        text,
        ...(answerText && answerStart > 0 && text.endsWith(answerText) ? { answerStart } : {}),
        cliSessionId: sessionId,
        externalId,
        timestamp: Number.isFinite(recordedAt) ? recordedAt : Date.now(),
        ...(line !== undefined && {
          line,
          sourceText: text + raw.slice(raw.trimEnd().length),
          ...(typeof id === "string" && { messageId: id }),
        }),
      };
      callbacks.onNativeReply?.(reply);
      if (callbacks.onNativeReplyRejected) {
        ids.add(externalId);
      }
      if (callbacks.onNativeReply || callbacks.onNativeReplyRejected) {
        if (!segmentHasReplies && answerText) {
          replies.clear();
          segmentHasReplies = true;
        }
        replies.set(externalId, {
          reply,
          messageId: typeof id === "string" ? id : undefined,
          ...(preToolAnswer && text.endsWith(preToolAnswer)
            ? { preToolAnswerStart: text.length - preToolAnswer.length }
            : {}),
          sourceText: answerText + segmentText.slice(segmentText.trimEnd().length),
        });
        observedExternalId = externalId;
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
      observedExternalId = undefined;
      segmentHasReplies = false;
      return text.slice(0, textStart);
    },
  };
}
