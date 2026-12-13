import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  SessionActivitySummaryBatchInput,
  SessionActivitySummaryBatchResult,
} from "../config/sessions/activity-summary-source.types.js";
import { readSessionActorCompleteTranscriptFromReplica } from "../config/sessions/session-actor-replica.js";
import { hasTranscriptMessage } from "../config/sessions/session-transcript-projection-append.js";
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
  const isOversized = ({ event, serializedBytes }: (typeof messages)[number]) =>
    serializedBytes > ACTIVITY_SUMMARY_MAX_BYTES &&
    isRecord(event) &&
    isRecord(event.message) &&
    (event.message.role === "user" || event.message.role === "assistant");
  const messageAt = (position: number) => {
    const row = messages[position];
    return !row || isOversized(row) ? undefined : { event: row.event, seq: position + 1 };
  };
  return structuredClone(
    selectActivitySummaryBatch({
      previous: params.previous,
      snapshot: {
        totalMessages: messages.length,
        activeLeafEntryId: current.activeLeafEntryId,
        snapshot: { generation: current.snapshot.transcript.version.generation ?? undefined },
      },
      watermark: current.snapshot.transcript.watermark,
      isOnActivePath: (entryId) =>
        current.rows.some(
          ({ event }) => isRecord(event) && event.type !== "session" && event.id === entryId,
        ),
      messageById: (id) =>
        messageAt(messages.findIndex(({ event }) => isRecord(event) && event.id === id)),
      readPage: (start, count, includeEarlier = false) => {
        const end = start + count;
        const hasOversizedMessages = messages
          .slice(includeEarlier ? 0 : start, end)
          .some(isOversized);
        const events: { event: unknown; seq: number }[] = [];
        let bytes = 0;
        for (let index = end - 1; index >= start; index -= 1) {
          const row = messages[index]!;
          if (bytes + row.serializedBytes <= ACTIVITY_SUMMARY_MAX_BYTES) {
            events.push({ event: row.event, seq: index + 1 });
            bytes += row.serializedBytes;
          }
        }
        return { events: events.toReversed(), scannedMessages: count, hasOversizedMessages };
      },
    }),
  );
}
