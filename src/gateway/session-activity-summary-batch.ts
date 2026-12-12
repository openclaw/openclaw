import type {
  SessionActivitySummaryBatchInput,
  SessionActivitySummaryBatchResult,
} from "../config/sessions/activity-summary-source.types.js";
import {
  ACTIVITY_SUMMARY_FORMAT_REVISION,
  ACTIVITY_SUMMARY_TEXT_FORMAT_REVISION,
} from "../config/sessions/activity-summary.js";

type Batch = NonNullable<SessionActivitySummaryBatchResult>;

export const ACTIVITY_SUMMARY_MAX_BYTES = 128 * 1024;

export function selectActivitySummaryBatch(params: {
  previous: SessionActivitySummaryBatchInput["previous"];
  snapshot: Batch["snapshot"];
  watermark: Batch["watermark"];
  isOnActivePath: (entryId: string) => boolean;
  readPage: (
    start: number,
    count: number,
    includeEarlier?: boolean,
  ) => Batch["page"] & { hasOversizedMessages?: boolean };
}): Batch {
  const { snapshot, watermark } = params;
  let previous = params.previous;
  if (
    previous &&
    (previous.generation !== (snapshot.snapshot.generation ?? null) ||
      previous.coveredMessages > snapshot.totalMessages ||
      (previous.leafEntryId && !params.isOnActivePath(previous.leafEntryId)))
  ) {
    previous = undefined;
  }
  const { totalMessages } = snapshot;
  if (
    previous?.coveredMessages === totalMessages &&
    (previous.formatRevision ?? 1) >= ACTIVITY_SUMMARY_TEXT_FORMAT_REVISION
  ) {
    const omitted =
      previous.omittedContent &&
      (previous.formatRevision === ACTIVITY_SUMMARY_FORMAT_REVISION ||
        params.readPage(totalMessages, 0, true).hasOversizedMessages === true);
    return {
      previous,
      snapshot,
      watermark,
      covered: totalMessages,
      page: { events: [], scannedMessages: 0 },
      omitted,
    };
  }
  const count = Math.min(64, totalMessages);
  const covered = totalMessages - count;
  const page = params.readPage(covered, count);
  return {
    previous,
    snapshot,
    watermark,
    covered,
    page,
    omitted: page.hasOversizedMessages === true,
  };
}
