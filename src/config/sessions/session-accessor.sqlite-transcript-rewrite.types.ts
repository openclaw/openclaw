import type { SqliteTranscriptSnapshotRow } from "./session-accessor.sqlite-read.js";

export type TranscriptReplacementOptions = {
  createdAtByIndex?: readonly number[];
  preserveSessionWindowRecency?: boolean;
  rebuildProjectionSynchronously?: true;
  scheduleProjectionReconcile?: boolean;
  onProjectionReconcileNeeded?: () => void;
  writtenRows?: SqliteTranscriptSnapshotRow[];
  captureSnapshotDigest?: true;
};

export type TranscriptRewriteOptions = {
  confirmRecording?: (
    seq: number,
    eventJson: string,
    payload: import("./transcript-payload.js").TranscriptPayloadRecord,
  ) => void;
  legacyTextStorage?: boolean;
  projectionCurrent?: boolean;
  touchMutation?: boolean;
  previousGeneration?: string | null;
  onProjectionReconcileNeeded?: () => void;
};
