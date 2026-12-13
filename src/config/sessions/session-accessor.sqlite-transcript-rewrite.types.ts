import type { SqliteTranscriptSnapshotRow } from "./session-accessor.sqlite-read.js";

export type TranscriptReplacementOptions = {
  createdAtByIndex?: readonly number[];
  /** Keep maintenance rewrites at their existing recency while invalidating stale projections. */
  preserveSessionWindowRecency?: boolean;
  /** Complete the projection before publishing this replacement. */
  rebuildProjectionSynchronously?: true;
  scheduleProjectionReconcile?: boolean;
  onProjectionReconcileNeeded?: () => void;
  /** Capture inserted bytes only when the caller retains a replacement snapshot. */
  writtenRows?: SqliteTranscriptSnapshotRow[];
  /** Return the digest for the canonical inserted rows without rereading the transcript. */
  captureSnapshotDigest?: true;
};

export type TranscriptRewriteOptions = {
  legacyTextStorage?: boolean;
  projectionCurrent?: boolean;
  touchMutation?: boolean;
  /** Generation observed by the writer inside this transaction. */
  previousGeneration?: string | null;
};
