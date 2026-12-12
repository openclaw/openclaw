import type { SessionActivitySummaryBatchInput } from "../config/sessions/activity-summary-source.types.js";
import { withCurrentProjectionSnapshot } from "../config/sessions/session-accessor.sqlite-active-projection.js";
import { resolveHistoryMessageSequence } from "../config/sessions/session-accessor.sqlite-history-projection.js";
import { resolveWorkerVisibleHistoryProjection } from "../config/sessions/session-accessor.sqlite-history-projection.worker.js";
import {
  hasOversizedVisibleMessages,
  iterateRecentVisibleMessagesByRole,
  resolveVisibleMessagePositions,
} from "../config/sessions/session-accessor.sqlite-reset-window.js";
import { isOnActivePathInProjection } from "../config/sessions/session-accessor.sqlite-transcript-anchor.js";
import {
  ACTIVITY_SUMMARY_MAX_BYTES,
  ACTIVITY_SUMMARY_ROLES,
  selectActivitySummaryBatch,
} from "./session-activity-summary-batch.js";
import { createBoundSessionHistorySubagentProjection } from "./session-history-readonly-reader.js";
import { resolveGatewaySessionStoreReadSources } from "./session-utils-store-candidates.js";
import type { GatewaySessionStoreReadSources } from "./session-utils-store.types.js";

export function readActivitySummaryBatch(params: SessionActivitySummaryBatchInput) {
  return withCurrentProjectionSnapshot(
    params.scope,
    (projection) => {
      const visible = resolveVisibleMessagePositions(projection);
      const { total } = visible;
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
        snapshot: {
          totalMessages: total,
          activeLeafEntryId: projection.state.leafEventId,
          snapshot: { generation: projection.generation },
        },
        watermark: {
          generation: projection.version.generation,
          maxSeq: projection.version.rawSeq,
        },
        isOnActivePath: (entryId) => isOnActivePathInProjection(projection, entryId),
        hasOversizedMessages: () =>
          hasOversizedVisibleMessages(
            projection,
            0,
            total,
            ACTIVITY_SUMMARY_MAX_BYTES,
            ACTIVITY_SUMMARY_ROLES,
          ),
        subagentCoordination,
        *messages(start, end) {
          const rows = iterateRecentVisibleMessagesByRole(
            projection,
            ACTIVITY_SUMMARY_ROLES,
            ACTIVITY_SUMMARY_MAX_BYTES,
            start,
            end,
          );
          let history: ReturnType<typeof resolveWorkerVisibleHistoryProjection> | undefined;
          for (const row of rows) {
            if (!row) {
              yield undefined;
              continue;
            }
            history ??= resolveWorkerVisibleHistoryProjection(projection);
            const seq = resolveHistoryMessageSequence(visible, history, row.seq - 1);
            if (seq !== undefined) {
              yield { event: row.event, seq };
            }
          }
        },
      });
    },
    { readOnly: true },
  );
}
