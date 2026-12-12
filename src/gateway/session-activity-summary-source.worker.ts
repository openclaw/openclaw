import type { SessionActivitySummaryBatchInput } from "../config/sessions/activity-summary-source.types.js";
import { withCurrentProjectionSnapshot } from "../config/sessions/session-accessor.sqlite-active-projection.js";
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

export function readActivitySummaryBatch(params: SessionActivitySummaryBatchInput) {
  return withCurrentProjectionSnapshot(
    params.scope,
    (projection) => {
      const { total } = resolveVisibleMessagePositions(projection);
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
        messages: (start, end) =>
          iterateRecentVisibleMessagesByRole(
            projection,
            ACTIVITY_SUMMARY_ROLES,
            ACTIVITY_SUMMARY_MAX_BYTES,
            start,
            end,
          ),
      });
    },
    { readOnly: true },
  );
}
