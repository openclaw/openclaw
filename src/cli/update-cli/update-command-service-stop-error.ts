import {
  ServiceInspectionError,
  GatewayServiceStopUnsafeError,
  isServiceInspectionReason,
} from "../../daemon/service-inspection-error.js";
import { collectNestedErrorCandidates } from "../../infra/error-graph-internal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  GatewayStateOwnerContentionError,
  StateDatabaseAccessError,
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "../../infra/gateway-state-owner-errors.js";
import {
  SqliteWorkerAdmissionTimeoutError,
  SqliteWorkerError,
} from "../../infra/sqlite-worker-error.js";
import { DoctorMaintenanceRefusalError } from "../../infra/update-doctor-result.js";
import { createUpdateFailureFact } from "../../infra/update-failure-facts.js";
import { UpdatePreMutationError } from "../../infra/update-pre-mutation-error.js";

/** Preserve the rejecting owner before aggregation and public diagnostic projection. */
export function createManagedServiceStopError(error: unknown, env?: NodeJS.ProcessEnv) {
  const cause =
    collectNestedErrorCandidates(error).findLast(
      (candidate) =>
        candidate instanceof ServiceInspectionError ||
        candidate instanceof StateDatabaseAdmissionPendingError ||
        candidate instanceof StateDatabaseOfflineMaintenanceError,
    ) ?? error;
  const reason = cause instanceof ServiceInspectionError ? cause.reason : undefined;
  const message = formatErrorMessage(cause);
  // The path belongs to this typed refusal. Remove it before generic path
  // redaction can consume the holder diagnostics that follow it.
  const detail =
    cause instanceof StateDatabaseAdmissionPendingError ||
    cause instanceof StateDatabaseOfflineMaintenanceError
      ? message.replaceAll(cause.databasePath, "<shared state>")
      : message;
  return new UpdatePreMutationError(
    reason ?? "managed-service-stop-failed",
    `Failed to stop managed gateway service before update: ${formatErrorMessage(error)}`,
    {
      cause: error,
      failureFacts: [
        createUpdateFailureFact(
          {
            check: "managed-service",
            code: reason ?? "managed-service-stop-failed",
            message: detail,
          },
          env,
        ),
      ],
    },
  );
}

const nativeFailureKinds = [
  [GatewayServiceStopUnsafeError, "unsafe-stop"],
  [DoctorMaintenanceRefusalError, "doctor-refusal"],
  [GatewayStateOwnerContentionError, "state-contention"],
  [StateDatabaseAdmissionPendingError, "state-admission-pending"],
  [StateDatabaseOfflineMaintenanceError, "offline-maintenance"],
  [StateDatabaseAccessError, "state-access"],
  [SqliteWorkerAdmissionTimeoutError, "sqlite-admission-timeout"],
  [SqliteWorkerError, "sqlite-worker"],
  [UpdatePreMutationError, "pre-mutation"],
] as const;

// Doctor renders the aggregate message, not its causes. Never interpolate native error text.
export function nativeFailureKind(error: unknown) {
  try {
    if (error instanceof ServiceInspectionError) {
      const reason = error.reason;
      return typeof reason === "string" && isServiceInspectionReason(reason)
        ? reason
        : "inspection";
    }
    for (const [type, kind] of nativeFailureKinds) {
      if (error instanceof type) {
        return kind;
      }
    }
  } catch {
    // Diagnostic inspection must not replace either failure.
  }
  return "other";
}
