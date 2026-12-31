import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  SessionActivitySummaryBatchInput,
  SessionActivitySummaryBatchResult,
} from "../config/sessions/activity-summary-source.types.js";
import { readSessionActorCompleteTranscriptFromReplica } from "../config/sessions/session-actor-replica.js";
import { hasTranscriptMessage } from "../config/sessions/session-transcript-projection-append.js";
import { readTranscriptRewriteHops } from "../config/sessions/session-transcript-rewrite-continuity.js";
import { isSubagentCoordinationHistoryInput } from "./chat-display-projection.history.js";
import {
  ACTIVITY_SUMMARY_MAX_BYTES,
  selectActivitySummaryBatch,
} from "./session-activity-summary-batch.js";

export function readActivitySummaryBatchFromReplica(
  params: SessionActivitySummaryBatchInput,
): SessionActivitySummaryBatchResult {
  const { scope } = params;
  if (!scope.storePath || !scope.sessionKey) {
    return undefined;
  }
  const current = readSessionActorCompleteTranscriptFromReplica({
    path: scope.storePath,
    sessionKey: scope.sessionKey,
    sessionId: scope.sessionId,
  });
  if (!current) {
    return undefined;
  }
  const messages: (typeof current.rows)[number][] = [];
  for (const row of current.rows) {
    const { event } = row;
    if (!isRecord(event) || event.type === "session" || !hasTranscriptMessage(event)) {
      continue;
    }
    if (isRecord(event.message) && isSubagentCoordinationHistoryInput(event.message, () => true)) {
      return undefined;
    }
    messages.push(row);
  }
  const isConversation = (event: unknown) =>
    isRecord(event) &&
    isRecord(event.message) &&
    (event.message.role === "user" || event.message.role === "assistant");
  const isOversized = ({ event, serializedBytes }: (typeof messages)[number]) =>
    serializedBytes > ACTIVITY_SUMMARY_MAX_BYTES && isConversation(event);
  const messageAt = (position: number) => {
    const row = messages[position];
    return !row || isOversized(row)
      ? undefined
      : { event: row.event, seq: position + 1, rawSeq: row.rawSeq };
  };
  const covered = params.previous?.coveredMessages ?? 0;
  const currentGeneration = current.snapshot.transcript.version.generation ?? null;
  const generationMismatch =
    params.previous !== undefined && params.previous.generation !== currentGeneration;
  const rawSeqAt = (messageIndex: number) => messages[messageIndex]?.rawSeq;
  return structuredClone(
    selectActivitySummaryBatch({
      previous: params.previous,
      snapshot: {
        totalMessages: messages.length,
        activeLeafEntryId: current.activeLeafEntryId,
        snapshot: { generation: current.snapshot.transcript.version.generation ?? undefined },
      },
      watermark: current.snapshot.transcript.watermark,
      rewriteHops: params.rewriteHops ?? readTranscriptRewriteHops(scope),
      rawSeqAt,
      coveredRawSeq:
        generationMismatch && params.previous?.verifiedRawSeq === undefined && covered > 0
          ? rawSeqAt(covered - 1)
          : covered > 0
            ? undefined
            : 0,
      isOnActivePath: (entryId) =>
        current.rows.some(
          ({ event }) => isRecord(event) && event.type !== "session" && event.id === entryId,
        ),
      messageById: (id) =>
        messageAt(messages.findIndex(({ event }) => isRecord(event) && event.id === id)),
      *recoveryRows(start, end) {
        let remaining = ACTIVITY_SUMMARY_MAX_BYTES;
        for (let i = start; i < end; i++) {
          const { event, serializedBytes } = messages[i]!;
          if (!isConversation(event)) {
            continue;
          }
          if (serializedBytes > remaining) {
            break;
          }
          remaining -= serializedBytes;
          yield { event, seq: i + 1, rawSeq: messages[i]!.rawSeq };
        }
      },
      readPage: (start, count, includeEarlier = false) => {
        const end = start + count;
        const hasOversizedMessages = messages
          .slice(includeEarlier ? 0 : start, end)
          .some(isOversized);
        const events: { event: unknown; seq: number; rawSeq: number }[] = [];
        let bytes = 0;
        for (let index = end - 1; index >= start; index -= 1) {
          const row = messages[index]!;
          if (bytes + row.serializedBytes <= ACTIVITY_SUMMARY_MAX_BYTES) {
            events.push({ event: row.event, seq: index + 1, rawSeq: row.rawSeq });
            bytes += row.serializedBytes;
          }
        }
        return { events: events.toReversed(), scannedMessages: count, hasOversizedMessages };
      },
    }),
  );
}
