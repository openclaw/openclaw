import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { ErrorCodes, errorShape } from "../../packages/gateway-protocol/src/index.js";
import { renderStorageFailureSummary } from "../agents/failover/assistant-request-failure-copy.js";
import { isFailoverError } from "../agents/failover/error.js";
import { isSandboxProvisioningError } from "../agents/sandbox/provisioning-error.js";
import { ConfigReadOnlyError } from "../config/config-write-guard.js";
import {
  SESSION_RESTART_REQUIRED_CODE,
  SessionSharingAuthorityUnknownError,
} from "../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { copyErrorDiagnostic } from "../infra/error-diagnostics.js";
import { formatErrorMessageWithCode } from "../infra/errors.js";
import {
  StateDatabaseAdmissionPendingError,
  isStateDatabaseAdmissionRefusal,
} from "../infra/gateway-state-owner-errors.js";
import {
  GatewayOperatorAccessUnavailableError,
  isPendingChatRecovery,
} from "../infra/operator-authority-error.js";
import { classifyGatewayStorageFailure } from "../infra/sqlite-error-diagnostics.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-contract.js";
import {
  AgentDatabaseAdmissionError,
  createAgentDatabaseAdmissionErrorShape,
} from "../state/agent-database-admission.js";
import { IncognitoSessionEndedError } from "../state/incognito-session-error.js";

function readProviderAuthoredDisplayMessage(candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (!isFailoverError(candidate)) {
      continue;
    }
    // The first FailoverError owns the presentation decision (PR #209947): an unmarked
    // fallback summary keeps the whole-chain failure instead of a nested leg's copy.
    if (
      candidate.providerAuthoredUserMessage === true &&
      typeof candidate.userMessage === "string"
    ) {
      return candidate.userMessage.trim() || undefined;
    }
    return undefined;
  }
  return undefined;
}

/** True when a session that only a Gateway restart can restore is anywhere in the error's causes. */
export function isSessionRestartRequiredError(error: unknown): boolean {
  return collectNestedErrorCandidates(error).some(
    (candidate) => candidate instanceof SessionSharingAuthorityUnknownError,
  );
}

export function errorShapeFromError(
  code: Parameters<typeof errorShape>[0],
  error: unknown,
  opts?: Parameters<typeof errorShape>[2] & { message?: string },
) {
  const { message, ...metadata } = opts ?? {};
  if (error instanceof ConfigReadOnlyError) {
    metadata.details = { code: error.code };
  }
  const outcomeUnknown = hasSqliteWorkerOutcomeUnknown(error);
  const candidates = collectNestedErrorCandidates(error);
  const unavailableAuthority = candidates.find(
    (candidate) => candidate instanceof GatewayOperatorAccessUnavailableError,
  );
  const ended = candidates.find((candidate) => candidate instanceof IncognitoSessionEndedError);
  const restartRequired = isSessionRestartRequiredError(error);
  const held = candidates.find(isStateDatabaseAdmissionRefusal);
  const storageFailure = classifyGatewayStorageFailure(error);
  const storageMessage =
    storageFailure === "unavailable" ||
    storageFailure === "SQLITE_FULL" ||
    storageFailure === "session_actor_reconciliation" ||
    storageFailure === "57014"
      ? renderStorageFailureSummary(storageFailure)
      : undefined;
  const shape = unavailableAuthority
    ? isPendingChatRecovery(error)
      ? errorShape(
          ErrorCodes.UNAVAILABLE,
          "This conversation is waiting to continue work from before the Gateway restarted. Send the same message again soon.",
          {
            retryable: true,
            details: { code: "CHAT_RECOVERY_PENDING" },
          },
        )
      : errorShape(ErrorCodes.UNAVAILABLE, unavailableAuthority.message, {
          retryable: true,
          details: { code: "OPERATOR_ACCESS_UNAVAILABLE" },
        })
    : error instanceof AgentDatabaseAdmissionError
      ? createAgentDatabaseAdmissionErrorShape(error.refusal)
      : ended instanceof IncognitoSessionEndedError
        ? errorShape(ErrorCodes.UNAVAILABLE, ended.message, {
            ...metadata,
            retryable: false,
            details: { code: ended.code },
          })
        : restartRequired
          ? errorShape(ErrorCodes.UNAVAILABLE, message ?? formatErrorMessageWithCode(error), {
              ...metadata,
              retryable: false,
              details: { code: SESSION_RESTART_REQUIRED_CODE },
            })
          : storageMessage
            ? errorShape(ErrorCodes.UNAVAILABLE, storageMessage, {
                ...metadata,
                ...(storageFailure === "unavailable" && !outcomeUnknown
                  ? {}
                  : {
                      retryable:
                        storageFailure === "SQLITE_FULL" &&
                        !outcomeUnknown &&
                        metadata.retryable !== false,
                    }),
                details: { code: storageFailure },
              })
            : errorShape(
                code,
                held?.holderPid !== undefined
                  ? `StateDatabaseAccessError: ${held instanceof StateDatabaseAdmissionPendingError ? "Schema lock" : "Offline maintenance"} (holder PID ${held.holderPid}). Wait for it to finish before trying again.`
                  : isSandboxProvisioningError(error)
                    ? formatErrorMessageWithCode(error)
                    : (message ??
                      readProviderAuthoredDisplayMessage(candidates) ??
                      formatErrorMessageWithCode(error)),
                metadata,
              );
  if (outcomeUnknown) {
    shape.retryable = false;
  }
  if (error instanceof Error) {
    Object.defineProperty(shape, "cause", { value: error });
  }
  copyErrorDiagnostic(error, shape);
  return shape;
}
