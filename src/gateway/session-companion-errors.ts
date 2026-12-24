type SessionCompanionAskErrorReason =
  | "busy"
  | "stopped"
  | "context-unavailable"
  | "timeout"
  | "session-missing"
  | "model-unavailable"
  | "image-input-unsupported"
  | "rate-limited"
  | "unavailable";

export class SessionCompanionAskError extends Error {
  constructor(
    readonly reason: SessionCompanionAskErrorReason,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "SessionCompanionAskError";
  }
}
