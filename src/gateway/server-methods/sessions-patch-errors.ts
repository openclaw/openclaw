import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import { SessionWorktreeLifecycleError } from "../../agents/worktrees/errors.js";
import { SESSION_LIFECYCLE_CHANGED_ERROR_REASON } from "../../config/sessions/lifecycle.js";
import { ARCHIVE_UNDO_CHANGED } from "../../config/sessions/session-archive-undo.js";
import { SqliteSessionMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-error.js";
import { AgentDeletionPendingError } from "../../sessions/session-agent-work-admission.js";
import { ModelAccountConnectAuthorityError } from "../model-account-connect-errors.js";
import { SessionMutationAuthorizationChangedError } from "../session-sharing.js";
import { workerCapacityErrorShape } from "../worker-overload-error.js";
import { SessionModelCatalogUnavailableError } from "./session-model-catalog-wait.js";
import { sessionLog } from "./sessions-shared.js";

export function unexpectedPatchError(key: string, error: unknown): ErrorShape {
  const capacity = workerCapacityErrorShape(error, "sessions.patch");
  if (capacity) {
    return capacity;
  }
  if (error instanceof Error && error.message === ARCHIVE_UNDO_CHANGED) {
    return errorShape(ErrorCodes.INVALID_REQUEST, ARCHIVE_UNDO_CHANGED);
  }
  if (error instanceof SqliteSessionMutationConflictError) {
    return errorShape(
      ErrorCodes.UNAVAILABLE,
      "Another update changed this session first, so yours was not saved. Refresh the session and retry.",
      { retryable: true },
    );
  }
  if (error instanceof AgentDeletionPendingError) {
    return errorShape(ErrorCodes.UNAVAILABLE, error.message);
  }
  if (error instanceof SessionModelCatalogUnavailableError) {
    return error.error;
  }
  if (error instanceof ModelAccountConnectAuthorityError) {
    return errorShape(ErrorCodes.FORBIDDEN, error.message);
  }
  if (error instanceof SessionMutationAuthorizationChangedError) {
    return error.error;
  }
  if (error instanceof SessionWorktreeLifecycleError) {
    return error.reason === "session-changed"
      ? sessionChangedError(key)
      : errorShape(ErrorCodes.UNAVAILABLE, error.message, { retryable: true });
  }
  if (hasSqliteWorkerOutcomeUnknown(error)) {
    sessionLog.warn(`sessions.patch: outcome unknown for ${key}: ${formatErrorMessage(error)}`);
    return errorShape(
      ErrorCodes.UNAVAILABLE,
      "Session patch settlement could not be confirmed. Refresh the session before retrying.",
      { retryable: false },
    );
  }
  sessionLog.warn(`sessions.patch: target failed for ${key}: ${formatErrorMessage(error)}`);
  const message = "Session patch failed unexpectedly. Retry the request.";
  return errorShape(ErrorCodes.UNAVAILABLE, message, { retryable: true });
}

export function sessionChangedError(key: string): ErrorShape {
  return errorShape(ErrorCodes.INVALID_REQUEST, `Session ${key} changed before patch. Retry.`, {
    details: { reason: SESSION_LIFECYCLE_CHANGED_ERROR_REASON },
  });
}

export function createCommitGuard(key: string, assertCurrent: (() => void) | undefined) {
  return (): ErrorShape | undefined => {
    try {
      assertCurrent?.();
      return undefined;
    } catch (error) {
      return unexpectedPatchError(key, error);
    }
  };
}

export function assertSessionPatchCommitAllowed(params: {
  personalModelSelection?: { assertCurrent: () => void };
  guards: Iterable<() => ErrorShape | undefined>;
  archiveTransitions: Iterable<{ assertCommitAllowed: () => void }>;
}): void {
  params.personalModelSelection?.assertCurrent();
  for (const guard of params.guards) {
    const error = guard();
    if (error) {
      throw new SessionMutationAuthorizationChangedError(error);
    }
  }
  for (const transition of params.archiveTransitions) {
    transition.assertCommitAllowed();
  }
}
