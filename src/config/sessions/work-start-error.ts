export const SESSION_WORK_START_INVALIDATED_ERROR_CODE = "SESSION_WORK_START_INVALIDATED";
export const SESSION_WORK_START_CHANGED_ERROR_CODE = "SESSION_WORK_START_CHANGED";

export type SessionWorkStartChangedReason =
  | "session_replaced"
  | "session_row_missing"
  | "session_row_created"
  | "retained_session_changed"
  | "store_incarnation_changed"
  | "operation_changed"
  | "lifecycle_claim_lost"
  | "persist_rejected";

export class SessionWorkStartInvalidatedError extends Error {
  readonly code = SESSION_WORK_START_INVALIDATED_ERROR_CODE;
  readonly reason?: SessionWorkStartChangedReason;

  override name = "SessionWorkStartInvalidatedError";

  constructor(
    message: string,
    options?: ErrorOptions & { reason?: SessionWorkStartChangedReason },
  ) {
    super(message, options);
    this.reason = options?.reason;
  }
}

export class SessionWorkStartChangedError extends Error {
  readonly code = SESSION_WORK_START_CHANGED_ERROR_CODE;
  readonly reason?: SessionWorkStartChangedReason;

  override name = "SessionWorkStartChangedError";

  constructor(
    message: string,
    options?: ErrorOptions & { reason?: SessionWorkStartChangedReason },
  ) {
    super(message, options);
    this.reason = options?.reason;
  }
}

export class SessionReplayAdmissionConflictError extends SessionWorkStartChangedError {
  constructor() {
    super("Persisted user turn changed before replay admission. Retry the turn.");
  }
}

export function createSessionWorkStartChangedError(
  sessionKey: string,
  reason?: SessionWorkStartChangedReason,
): SessionWorkStartChangedError {
  return new SessionWorkStartChangedError(
    `Session "${sessionKey}" changed while starting work. Retry.`,
    { reason },
  );
}

const SESSION_WORK_START_CHANGED_REASONS: ReadonlySet<string> =
  new Set<SessionWorkStartChangedReason>([
    "session_replaced",
    "session_row_missing",
    "session_row_created",
    "retained_session_changed",
    "store_incarnation_changed",
    "operation_changed",
    "lifecycle_claim_lost",
    "persist_rejected",
  ]);

export function readSessionWorkStartChangedReason(
  error: unknown,
): SessionWorkStartChangedReason | undefined {
  for (let current = error, depth = 0; current instanceof Error && depth < 4; depth += 1) {
    const reason: unknown = (current as { reason?: unknown }).reason;
    if (typeof reason === "string" && SESSION_WORK_START_CHANGED_REASONS.has(reason)) {
      return reason as SessionWorkStartChangedReason;
    }
    current = current.cause;
  }
  return undefined;
}

export type SessionChangeRejection = Error & { readonly reason: SessionWorkStartChangedReason };

export function createSessionChangeRejection(
  sessionKey: string,
  reason: SessionWorkStartChangedReason,
): SessionChangeRejection {
  return Object.assign(new Error(`Session "${sessionKey}" changed while starting work. Retry.`), {
    reason,
  });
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
