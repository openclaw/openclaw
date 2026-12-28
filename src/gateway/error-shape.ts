import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { ErrorCodes, errorShape } from "../../packages/gateway-protocol/src/index.js";
import { renderStorageFailureSummary } from "../agents/failover/assistant-request-failure-copy.js";
import { isFailoverError } from "../agents/failover/error.js";
import { isSandboxProvisioningError } from "../agents/sandbox/provisioning-error.js";
import { ConfigReadOnlyError } from "../config/config-write-guard.js";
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
import {
  classifyGatewayStorageFailure,
  findMaskedStorageDiagnosis,
  type GatewayStorageFailure,
  isSqliteLockError,
} from "../infra/sqlite-error-diagnostics.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-contract.js";
import {
  AgentDatabaseAdmissionError,
  createAgentDatabaseAdmissionErrorShape,
} from "../state/agent-database-admission.js";
import { IncognitoSessionEndedError } from "../state/incognito-session-error.js";
import { UnconfirmedQueuedStopError } from "./conversation-errors.js";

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

function selectQueuedStopFailure(candidates: readonly unknown[]) {
  let selected:
    | {
        error: UnconfirmedQueuedStopError;
        failure: GatewayStorageFailure | undefined;
        diagnosis: GatewayStorageFailure | undefined;
      }
    | undefined;
  for (const error of candidates) {
    if (!(error instanceof UnconfirmedQueuedStopError)) {
      continue;
    }
    const failure = classifyGatewayStorageFailure(error);
    const diagnosis =
      failure === "session_actor_reconciliation" || failure === "unavailable"
        ? findMaskedStorageDiagnosis(error)
        : failure;
    if (diagnosis === "SQLITE_FULL") {
      return { error, failure, diagnosis };
    }
    if (!selected || (!selected.diagnosis && (diagnosis || !selected.failure))) {
      selected = { error, failure, diagnosis };
    }
  }
  return selected;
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
  const held = candidates.find(isStateDatabaseAdmissionRefusal);
  const queuedStop = selectQueuedStopFailure(candidates);
  const storageFailure = queuedStop
    ? outcomeUnknown
      ? "session_actor_reconciliation"
      : queuedStop.failure
    : classifyGatewayStorageFailure(error);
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
  if (queuedStop) {
    const { diagnosis } = queuedStop;
    const contention = diagnosis === "SQLITE_BUSY" || diagnosis === "SQLITE_LOCKED";
    if (contention && !outcomeUnknown && isSqliteLockError(queuedStop.error.cause)) {
      shape.details = { errorKind: "state_contention" };
    }
    const guidance =
      diagnosis === "SQLITE_FULL" && outcomeUnknown
        ? "The disk is full. Free up space on the computer running OpenClaw."
        : diagnosis === "SQLITE_IOERR" && outcomeUnknown
          ? "Check the storage on the computer running OpenClaw."
          : renderStorageFailureSummary(diagnosis);
    shape.message = contention
      ? "The server is busy. The queued message may still run.\n\nCheck its status before resending or restarting OpenClaw."
      : guidance
        ? [guidance, queuedStop.error.message].join(" ")
        : queuedStop.error.message;
  }
  if (outcomeUnknown || queuedStop) {
    shape.retryable = false;
  }
  if (error instanceof Error) {
    Object.defineProperty(shape, "cause", { value: error });
  }
  copyErrorDiagnostic(error, shape);
  return shape;
}
