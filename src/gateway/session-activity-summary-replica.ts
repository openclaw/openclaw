import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  SessionActivitySummaryBatchInput,
  SessionActivitySummaryBatchResult,
} from "../config/sessions/activity-summary-source.types.js";
import { readSessionActorCompleteTranscriptFromReplica } from "../config/sessions/session-actor-replica.js";
import { hasTranscriptMessage } from "../config/sessions/session-transcript-projection-append.js";
import {
  ACTIVITY_SUMMARY_MAX_BYTES,
  selectActivitySummaryBatch,
} from "./session-activity-summary-batch.js";

/** Complete linear context already has the worker's stored byte lengths and active path. */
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
  const messages = current.rows.filter(
    ({ event }) => isRecord(event) && event.type !== "session" && hasTranscriptMessage(event),
  );
  const isOversized = ({ event, serializedBytes }: (typeof messages)[number]) =>
    serializedBytes > ACTIVITY_SUMMARY_MAX_BYTES &&
    isRecord(event) &&
    isRecord(event.message) &&
    (event.message.role === "user" || event.message.role === "assistant");
  return selectActivitySummaryBatch({
    previous: params.previous,
    snapshot: {
      totalMessages: messages.length,
      activeLeafEntryId: current.activeLeafEntryId,
      snapshot: { generation: current.snapshot.transcript.version.generation ?? undefined },
    },
    watermark: { ...current.snapshot.transcript.watermark },
    isOnActivePath: (entryId) =>
      current.rows.some(
        ({ event }) => isRecord(event) && event.type !== "session" && event.id === entryId,
      ),
    hasOversizedMessages: () => messages.some(isOversized),
    *messages() {
      for (let position = messages.length - 1; position >= 0; position--) {
        const row = messages[position]!;
        yield { position, event: isOversized(row) ? undefined : row.event };
      }
    },
  });
}
