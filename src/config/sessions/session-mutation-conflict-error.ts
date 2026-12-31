import {
  collectErrorGraphCandidates,
  readErrorCauses,
} from "@openclaw/normalization-core/error-coercion";

export class SqliteSessionMutationConflictError extends Error {
  constructor(readonly operationLabel: string) {
    super(`Session state changed while preparing ${operationLabel}`);
    this.name = "SqliteSessionMutationConflictError";
  }
}

export class SqliteTranscriptMutationConflictError extends Error {
  constructor(readonly sessionId: string) {
    super(`Transcript changed while preparing rewrite for ${sessionId}`);
    this.name = "SqliteTranscriptMutationConflictError";
  }
}

export function isSqliteTranscriptMutationConflict(error: unknown): boolean {
  return collectErrorGraphCandidates(error, readErrorCauses).some(
    (candidate) => candidate instanceof SqliteTranscriptMutationConflictError,
  );
}

export class SessionForkTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionForkTooLargeError";
  }
}

export class SessionEntryLifecycleUpsertConflictError extends Error {
  constructor(readonly sessionKey: string) {
    super(`Session entry changed before lifecycle upsert for ${sessionKey}`);
    this.name = "SessionEntryLifecycleUpsertConflictError";
  }
}
