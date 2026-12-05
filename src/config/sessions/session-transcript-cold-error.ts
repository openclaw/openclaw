import { isRecord } from "@openclaw/normalization-core/record-coerce";

// Worker error transport must not load the cold-storage database implementation.
export class SessionTranscriptColdError extends Error {
  readonly code = "TRANSCRIPT_COLD";
  constructor(readonly sessionId = "") {
    super(
      `Transcript${sessionId ? ` ${sessionId}` : ""} is in cold storage. Restore its archive before reading or changing the transcript.`,
    );
    this.name = "SessionTranscriptColdError";
  }
}

/** Generic SQLite workers retain the error name and code across the process boundary. */
export function isSessionTranscriptColdError(error: unknown): boolean {
  return (
    isRecord(error) &&
    error.name === "SessionTranscriptColdError" &&
    error.code === "TRANSCRIPT_COLD"
  );
}
