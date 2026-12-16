/** Stable code that survives channel and framework error wrappers. */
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

export function createSessionWorkStartChangedError(
  sessionKey: string,
): SessionWorkStartChangedError {
  return new SessionWorkStartChangedError(
    `Session "${sessionKey}" changed while starting work. Retry.`,
  );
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
