export class SessionTranscriptProjectionUnavailableError extends Error {
  constructor(
    readonly sessionId: string,
    readonly reason: "rebuilding" | "window-changed" = "rebuilding",
  ) {
    super(
      `Session transcript ${reason === "rebuilding" ? "projection is rebuilding" : "history window changed"}: ${sessionId}`,
    );
    this.name = "SessionTranscriptProjectionUnavailableError";
  }
}

export function isRebuildingSessionTranscript(
  error: unknown,
  target: { sessionId: string },
): error is SessionTranscriptProjectionUnavailableError {
  return (
    isSessionTranscriptProjectionUnavailableError(error) &&
    error.reason === "rebuilding" &&
    error.sessionId === target.sessionId
  );
}

export function isSessionTranscriptProjectionUnavailableError(
  error: unknown,
): error is SessionTranscriptProjectionUnavailableError {
  return error instanceof SessionTranscriptProjectionUnavailableError;
}
