type SessionCompanionAskErrorReason =
  | "busy"
  | "stopped"
  | "context-unavailable"
  | "timeout"
  | "session-missing"
  | "model-unavailable"
  | "image-input-unsupported"
  | "unavailable";

export class SessionCompanionAskError extends Error {
  constructor(
    readonly reason: SessionCompanionAskErrorReason,
    message: string,
  ) {
    super(message);
    this.name = "SessionCompanionAskError";
  }
}
