export type TranscriptAppendScheduler = (
  write: (assertCurrent: () => void) => Promise<void>,
) => Promise<void>;

export type TranscriptExportWriteKey =
  | "transcripts.markPendingExports"
  | "transcripts.recordExportManifest";
