import type { SessionActivitySummaryBatchInput } from "../config/sessions/activity-summary-source.types.js";
import { readSessionTranscriptBoundedMessageTailPageFromProjection } from "../config/sessions/session-accessor.sqlite-active-events-read.js";
import { withCurrentProjectionSnapshot } from "../config/sessions/session-accessor.sqlite-active-projection.js";
import { resolveHistoryMessageSequence } from "../config/sessions/session-accessor.sqlite-history-projection.js";
import { resolveWorkerVisibleHistoryProjection } from "../config/sessions/session-accessor.sqlite-history-projection.worker.js";
import { readSessionTranscriptHistoryEventByIdFromProjection } from "../config/sessions/session-accessor.sqlite-history-query.js";
import {
  readVisibleConversationPrefix,
  resolveVisibleMessagePositions,
} from "../config/sessions/session-accessor.sqlite-reset-window.js";
import { isOnActivePathInProjection } from "../config/sessions/session-accessor.sqlite-transcript-anchor.js";
import {
  ACTIVITY_SUMMARY_MAX_BYTES,
  selectActivitySummaryBatch,
} from "./session-activity-summary-batch.js";
import { createBoundSessionHistorySubagentProjection } from "./session-history-readonly-reader.js";
import { resolveGatewaySessionStoreReadSources } from "./session-utils-store-candidates.js";
import type { GatewaySessionStoreReadSources } from "./session-utils-store.types.js";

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
      return selectActivitySummaryBatch({
        previous: params.previous,
        snapshot,
        watermark: {
          generation: projection.version.generation,
          maxSeq: projection.version.rawSeq,
        },
        isOnActivePath: (entryId) => isOnActivePathInProjection(projection, entryId),
        subagentCoordination,
        recoveryRows: (start, end) =>
          historyRows(
            readVisibleConversationPrefix(projection, start, end, ACTIVITY_SUMMARY_MAX_BYTES),
          ),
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
