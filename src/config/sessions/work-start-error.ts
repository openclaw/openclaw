export const SESSION_WORK_START_INVALIDATED_ERROR_CODE = "SESSION_WORK_START_INVALIDATED";
export const SESSION_WORK_START_CHANGED_ERROR_CODE = "SESSION_WORK_START_CHANGED";

export class SessionWorkStartInvalidatedError extends Error {
  readonly code = SESSION_WORK_START_INVALIDATED_ERROR_CODE;

  override name = "SessionWorkStartInvalidatedError";
}

export class SessionWorkStartChangedError extends Error {
  readonly code = SESSION_WORK_START_CHANGED_ERROR_CODE;

  override name = "SessionWorkStartChangedError";
}

export class SessionReplayAdmissionConflictError extends SessionWorkStartChangedError {
  constructor() {
    super("Persisted user turn changed before replay admission. Retry the turn.");
  }
}

/** Why a turn's session stopped matching what it was admitted against. Logged in the message. */
export type SessionWorkStartChange =
  | "session replaced"
  | "session removed"
  | "session replaced or removed"
  | "session state changed"
  | "session created"
  | "session source changed"
  | "turn interrupted"
  | "reply operation changed"
  | "entry not saved"
  | "cron claim lost"
  | "cron run state changed";

export function formatSessionWorkStartChange(
  sessionKey: string,
  change: SessionWorkStartChange,
): string {
  return `Session "${sessionKey}" changed while starting work (${change}). Retry.`;
}

export function createSessionWorkStartChangedError(
  sessionKey: string,
  change: SessionWorkStartChange,
): SessionWorkStartChangedError {
  return new SessionWorkStartChangedError(formatSessionWorkStartChange(sessionKey, change));
}

const retryPendingRejections = new WeakSet<SessionWorkStartChangedError>();

/** Marks a start rejection whose owner will hand the attempt back for retry, so no failure notice is surfaced. */
export function markSessionWorkStartRetryPending(error: SessionWorkStartChangedError): void {
  retryPendingRejections.add(error);
}

export function isSessionWorkStartRetryPending(error: unknown): boolean {
  return error instanceof SessionWorkStartChangedError && retryPendingRejections.has(error);
}

export function isSessionWorkStartInvalidatedError(
  error: unknown,
): error is SessionWorkStartInvalidatedError | SessionWorkStartChangedError {
  return (
    error instanceof SessionWorkStartInvalidatedError ||
    error instanceof SessionWorkStartChangedError ||
    (typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === SESSION_WORK_START_INVALIDATED_ERROR_CODE ||
        error.code === SESSION_WORK_START_CHANGED_ERROR_CODE))
  );
}
