import type { SessionActivitySummaryBatchInput } from "../config/sessions/activity-summary-source.types.js";
import { readSessionTranscriptBoundedMessageTailPageFromProjection } from "../config/sessions/session-accessor.sqlite-active-events-read.js";
import { withCurrentProjectionSnapshot } from "../config/sessions/session-accessor.sqlite-active-projection.js";
import { resolveHistoryMessageSequence } from "../config/sessions/session-accessor.sqlite-history-projection.js";
import { resolveWorkerVisibleHistoryProjection } from "../config/sessions/session-accessor.sqlite-history-projection.worker.js";
import { readSessionTranscriptHistoryEventByIdFromProjection } from "../config/sessions/session-accessor.sqlite-history-query.js";
import {
  parseActiveTranscriptMessageRow,
  selectMessageMetadata,
  selectMessagePayload,
  selectMessageRows,
  type CurrentTranscriptProjection,
  type SessionTranscriptMessageEvent,
} from "../config/sessions/session-accessor.sqlite-projection-read.js";
import {
  iterateVisibleMessageMetadata,
  selectVisibleMessageRanges,
  resolveVisibleMessagePositions,
} from "../config/sessions/session-accessor.sqlite-reset-window.js";
import { isOnActivePathInProjection } from "../config/sessions/session-accessor.sqlite-transcript-anchor.js";
import { readTranscriptRewriteHops } from "../config/sessions/session-transcript-rewrite-continuity.js";
import { transcriptPredicateSql } from "../config/sessions/transcript-payload.js";
import { assertTranscriptNavigationValid } from "../config/sessions/transcript-predicate-fields.js";
import { executeSqliteQuerySync, iterateSqliteQuerySync } from "../infra/kysely-sync.js";
import {
  ACTIVITY_SUMMARY_MAX_BYTES,
  selectActivitySummaryBatch,
} from "./session-activity-summary-batch.js";
import { createBoundSessionHistorySubagentProjection } from "./session-history-readonly-reader.js";
import { resolveGatewaySessionStoreReadSources } from "./session-utils-store-candidates.js";
import type { GatewaySessionStoreReadSources } from "./session-utils-store.types.js";

function readVisibleConversationPrefix(
  projection: CurrentTranscriptProjection,
  start: number,
  endExclusive: number,
): SessionTranscriptMessageEvent[] {
  const { database, resolved } = projection;
  const validity = transcriptPredicateSql(database.db, "navigation_valid", "event");
  const role = transcriptPredicateSql(database.db, "message_role", "event");
  const positions: number[] = [];
  let remaining = ACTIVITY_SUMMARY_MAX_BYTES;
  ranges: for (const range of selectVisibleMessageRanges(projection, start, endExclusive)) {
    const query = selectMessageMetadata(selectMessageRows(database, resolved.sessionId, range))
      .select(validity.as("navigation_valid"))
      .where((eb) => eb.or([eb(role, "in", ["user", "assistant"]), eb(validity, "=", 0)]));
    for (const row of iterateSqliteQuerySync(database.db, query)) {
      assertTranscriptNavigationValid(row.navigation_valid);
      if (row.serialized_bytes > remaining) {
        break ranges;
      }
      remaining -= row.serialized_bytes;
      positions.push(row.message_position);
    }
  }
  if (!positions.length) {
    return [];
  }
  const payloads = selectMessagePayload(
    selectMessageRows(database, resolved.sessionId, { positions }),
  );
  return executeSqliteQuerySync(database.db, payloads).rows.map((row) =>
    parseActiveTranscriptMessageRow(row, projection),
  );
}

export function readActivitySummaryBatch(params: SessionActivitySummaryBatchInput) {
  return withCurrentProjectionSnapshot(
    params.scope,
    (projection) => {
      const snapshot = readSessionTranscriptBoundedMessageTailPageFromProjection(projection, {
        maxBytes: 0,
        maxMessages: 0,
        offset: 0,
      });
      const visible = resolveVisibleMessagePositions(projection);
      const historyRows = (rows: typeof snapshot.events) => {
        if (!rows.length) {
          return rows;
        }
        const history = resolveWorkerVisibleHistoryProjection(projection);
        return rows.flatMap((row) => {
          const seq = resolveHistoryMessageSequence(visible, history, row.seq - 1);
          return seq === undefined ? [] : [{ ...row, seq }];
        });
      };
      const discovery = params.history?.sourceDiscovery;
      let sources: GatewaySessionStoreReadSources | undefined;
      projection.resolveVisibleHistory = resolveWorkerVisibleHistoryProjection;
      const subagentCoordination = createBoundSessionHistorySubagentProjection(
        (read) => read(projection),
        params.history?.stateDatabase,
        () =>
          discovery
            ? (sources ??= resolveGatewaySessionStoreReadSources(discovery).sources)
            : undefined,
      );
      const covered = params.previous?.coveredMessages ?? 0;
      const generationMismatch =
        params.previous !== undefined &&
        params.previous.generation !== (snapshot.snapshot.generation ?? null);
      const rawSeqAt = (messageIndex: number) => {
        for (const row of iterateVisibleMessageMetadata(
          projection,
          messageIndex,
          messageIndex + 1,
        )) {
          return row.event_seq;
        }
        return undefined;
      };
      return selectActivitySummaryBatch({
        previous: params.previous,
        snapshot,
        watermark: {
          generation: projection.version.generation,
          maxSeq: projection.version.rawSeq,
        },
        rewriteHops: params.rewriteHops ?? readTranscriptRewriteHops(params.scope),
        rawSeqAt,
        coveredRawSeq:
          generationMismatch && params.previous?.verifiedRawSeq === undefined && covered > 0
            ? rawSeqAt(covered - 1)
            : covered > 0
              ? undefined
              : 0,
        isOnActivePath: (entryId) => isOnActivePathInProjection(projection, entryId),
        subagentCoordination,
        recoveryRows: (start, end) =>
          historyRows(readVisibleConversationPrefix(projection, start, end)),
        messageById: (id) =>
          readSessionTranscriptHistoryEventByIdFromProjection(projection, id, {
            currentOnly: true,
            maxBytes: ACTIVITY_SUMMARY_MAX_BYTES - 1,
          }),
        readPage(start, count, includeEarlier = false) {
          const page = readSessionTranscriptBoundedMessageTailPageFromProjection(projection, {
            maxBytes: ACTIVITY_SUMMARY_MAX_BYTES,
            maxMessages: count,
            offset: snapshot.totalMessages - start - count,
            oversizedMessageCheck: { roles: ["user", "assistant"], includeEarlier },
          });
          return { ...page, events: historyRows(page.events) };
        },
      });
    },
    { readOnly: true },
  );
}
