import {
  ServiceInspectionError,
  GatewayServiceStopUnsafeError,
  GatewayMaintenanceResidentChangedError,
  isServiceInspectionReason,
} from "../../daemon/service-inspection-error.js";
import { GatewayServiceAuthorityError } from "../../daemon/service-update-authority.js";
import { collectNestedErrorCandidates } from "../../infra/error-graph-internal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  GatewayStateOwnerContentionError,
  StateDatabaseAccessError,
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "../../infra/gateway-state-owner-errors.js";
import { isSqliteLockError } from "../../infra/sqlite-error-diagnostics.js";
import { SqliteCoordinatorError } from "../../infra/sqlite-lifecycle-errors.js";
import {
  SqliteWorkerAdmissionTimeoutError,
  hasSqliteWorkerErrorCode,
} from "../../infra/sqlite-worker-error.js";
import { updateAdmissionProducer } from "../../infra/update-admission-diagnostic.js";
import { DoctorMaintenanceRefusalError } from "../../infra/update-doctor-result.js";
import { createUpdateFailureFact } from "../../infra/update-failure-facts.js";
import { UpdatePreMutationError } from "../../infra/update-pre-mutation-error.js";
import { isStateDatabaseReadAdmissionInvalidatedError } from "../../state/openclaw-state-db-async-lifecycle.js";

export { describeMaintenancePair } from "../../infra/gateway-state-maintenance-holder.js";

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
  [GatewayMaintenanceResidentChangedError, "resident-changed"],
  [GatewayServiceAuthorityError, "service-authority"],
  [DoctorMaintenanceRefusalError, "doctor-refusal"],
  [GatewayStateOwnerContentionError, "state-contention"],
  [StateDatabaseAdmissionPendingError, "state-admission-pending"],
  [StateDatabaseOfflineMaintenanceError, "offline-maintenance"],
  [StateDatabaseAccessError, "state-access"],
  [SqliteWorkerAdmissionTimeoutError, "sqlite-admission-timeout"],
  [SqliteCoordinatorError, "sqlite-coordinator"],
  [UpdatePreMutationError, "pre-mutation"],
] as const;

export type GuardFailure = { guard: "caller" | "native"; error: unknown };

// Native callers may wrap a guard refusal. Attribute only the same thrown object,
// never a matching message. Doctor prints this summary instead of the cause graph.
export function nativeFailure(error: unknown, failure?: GuardFailure) {
  try {
    const graph = collectNestedErrorCandidates(error);
    const matched =
      failure &&
      (error === failure.error ||
        (failure.error instanceof Error && graph.includes(failure.error)));
    const guard = matched ? failure.guard : "operation";
    const causes =
      matched && error !== failure.error ? collectNestedErrorCandidates(failure.error) : graph;
    const producer = updateAdmissionProducer(matched ? failure.error : error);
    const prefix = producer ? `${guard}:${producer}` : guard;
    for (const cause of causes) {
      if (isStateDatabaseReadAdmissionInvalidatedError(cause)) {
        return `${prefix}:read-invalidated`;
      }
      if (isSqliteLockError(cause)) {
        return `${prefix}:sqlite-lock`;
      }
      for (const code of ["closed", "overloaded", "unavailable", "outcome-unknown"] as const) {
        if (hasSqliteWorkerErrorCode(cause, code)) {
          return `${prefix}:sqlite-${code}`;
        }
      }
    }
    for (const cause of causes) {
      if (cause instanceof ServiceInspectionError) {
        const reason = cause.reason;
        return `${prefix}:${typeof reason === "string" && isServiceInspectionReason(reason) ? reason : "inspection"}`;
      }
      for (const [type, kind] of nativeFailureKinds) {
        if (cause instanceof type) {
          return `${prefix}:${kind}`;
        }
      }
    }
    return `${prefix}:other`;
  } catch {
    // Diagnostic inspection must not replace either failure.
    return "unclassified";
  }
}

// The broker can recheck custody after its call but before reporting a mutation.
// Passing this gate proves neither dispatch nor completion.
export function observeStopGate(
  enabled: boolean | undefined,
  check: (() => void) | undefined,
  passed: () => void,
) {
  if (!enabled) {
    return check;
  }
  return () => {
    check?.();
    passed();
  };
}
