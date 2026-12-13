import { ConfigMutationConflictError } from "../config/mutation-conflict.js";
import { collectNestedErrorCandidates } from "../infra/error-graph-internal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isTerminalSqliteIntegrityError } from "../infra/sqlite-integrity.js";
import { OpenClawStateOwnershipError } from "../infra/sqlite-lifecycle-errors.js";
import { isSqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
import { findStartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";
import { withoutFileLogging } from "../logging/state.js";
import { ExitError } from "../runtime.js";
import { isAgentDatabaseOwnershipMismatchError } from "../state/agent-database-admission.js";

/** Admission, final reads and in-process restarts share the same terminal refusal facts. */
export function isStartupConfigRefusal(error: unknown): boolean {
  // Explicit maintenance and known config/storage/ownership refusals park a managed Gateway.
  // Unavailable reads, scratch allocation, and cleanup retain their ordinary failure.
  return (
    Boolean(findStartupMaintenanceRequiredError(error)) ||
    isAgentDatabaseOwnershipMismatchError(error) ||
    collectNestedErrorCandidates(error).some(
      (failure) =>
        failure instanceof Error &&
        (failure instanceof OpenClawStateOwnershipError ||
          failure instanceof ConfigMutationConflictError ||
          isSqliteSchemaMismatchError(failure) ||
          isTerminalSqliteIntegrityError(failure) ||
          failure.name === "SqliteRepairableForeignKeyError"),
    )
  );
}

/** Preserve explicit exits and operational failures after the caller's cleanup has settled. */
export function rethrowStartupConfigFailure(error: unknown): never {
  if (error instanceof ExitError || !isStartupConfigRefusal(error)) {
    throw error;
  }
  return throwStartupMigrationRefusal(
    error instanceof ConfigMutationConflictError
      ? `${formatErrorMessage(error)}. Retry startup so the changed config can be validated.`
      : formatErrorMessage(error),
    error,
  );
}

function throwStartupMigrationRefusal(message: string, cause?: unknown): never {
  // ExitError bypasses entry.ts's generic failure formatter, so report the owned reason here.
  withoutFileLogging(() => console.error(message));
  throw Object.assign(new ExitError(78, message), { cause });
}

export function throwStartupMigrationGuardRejected(): never {
  throw new Error(
    "OpenClaw startup migrations were skipped because the selected config changed during startup; refusing to report the gateway ready. Retry startup so the new config can be validated.",
  );
}

// Refuse before any startup writes. This probe borrows no ownership from the
// runtime lock, which remains with the Gateway run loop's restart lifecycle.
export async function refuseStartupMigrationsForLiveGatewayOwner(
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (env.VITEST || env.NODE_ENV === "test") {
    return;
  }
  const { readActiveGatewayLockIdentity } = await import("../infra/gateway-lock.js");
  const activeGateway = await readActiveGatewayLockIdentity({ env });
  if (activeGateway) {
    throwStartupMigrationRefusal(
      `Another gateway (pid ${activeGateway.pid}) already owns this state directory; refusing to run automatic startup migrations or report the gateway ready. Stop it with "openclaw gateway stop" (or select a different OPENCLAW_STATE_DIR), then retry startup.`,
    );
  }
}
