export class SessionTranscriptColdError extends Error {
  readonly code = "TRANSCRIPT_COLD";
  constructor(readonly sessionId = "") {
    super(
      `Transcript${sessionId ? ` ${sessionId}` : ""} is in cold storage. Restore its archive before reading or changing the transcript.`,
    );
    this.name = "SessionTranscriptColdError";
  }
}

export function describeTranscriptCorrectionFailure(
  action: string,
  error: unknown,
  format: (error: unknown) => string,
): string {
  return error instanceof SessionTranscriptColdError
    ? `${action} skipped: transcript archived before the rewrite committed`
    : `${action} failed: ${format(error)}`;
}
