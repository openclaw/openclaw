import { formatRecoveryCommand } from "../cli/command-format.js";
import { ConfigMutationConflictError } from "../config/mutation-conflict.js";
import { collectNestedErrorCandidates } from "../infra/error-graph-internal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isSqliteCorruptionError } from "../infra/sqlite-error-diagnostics.js";
import { isTerminalSqliteIntegrityError } from "../infra/sqlite-integrity.js";
import { OpenClawStateOwnershipError } from "../infra/sqlite-lifecycle-errors.js";
import { isSqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
import { findStartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";
import {
  formatDamagedServiceDatabase,
  formatStartupStateDatabaseCorruption,
  GatewayServiceDatabaseCorruptionError,
} from "../infra/state-repair-message.js";
import { withoutFileLogging } from "../logging/state.js";
import { ExitError } from "../runtime.js";
import {
  AgentDatabaseAdmissionError,
  isAgentDatabaseOwnershipMismatchError,
} from "../state/agent-database-admission.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";

export function isStartupConfigRefusal(error: unknown): boolean {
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

export function rethrowStartupConfigFailure(error: unknown): never {
  if (error instanceof ExitError) {
    throw error;
  }
  const failures = collectNestedErrorCandidates(error);
  const serviceDatabaseCorruption = failures.find(
    (failure) => failure instanceof GatewayServiceDatabaseCorruptionError,
  );
  if (serviceDatabaseCorruption) {
    return throwStartupMigrationRefusal(
      `OpenClaw cannot start: ${formatDamagedServiceDatabase(serviceDatabaseCorruption, serviceDatabaseCorruption.databasePath)}`,
      error,
    );
  }
  const corruption = failures.findLast(
    (failure) => failure instanceof Error && failure.message && isSqliteCorruptionError(failure),
  );
  const agentFailure = failures.some(
    (failure) =>
      failure instanceof AgentDatabaseAdmissionError ||
      (failure instanceof Error &&
        ("sourcePath" in failure || failure.message.includes("openclaw-agent.sqlite"))),
  );
  if (corruption && !agentFailure) {
    const statePath = resolveOpenClawStateSqlitePath(process.env);
    const reason = formatErrorMessage(corruption);
    return throwStartupMigrationRefusal(
      formatStartupStateDatabaseCorruption(statePath, reason),
      error,
    );
  }
  if (!isStartupConfigRefusal(error)) {
    throw error;
  }
  let message = formatErrorMessage(error);
  if (error instanceof ConfigMutationConflictError) {
    message += ". Retry startup so the changed config can be validated.";
  }
  return throwStartupMigrationRefusal(message, error);
}

function throwStartupMigrationRefusal(message: string, cause?: unknown): never {
  withoutFileLogging(() => console.error(message));
  throw Object.assign(new ExitError(78, message), { cause });
}

export function throwStartupMigrationGuardRejected(): never {
  throw new Error(
    "OpenClaw startup migrations were skipped because the selected config changed during startup; refusing to report the gateway ready. Retry startup so the new config can be validated.",
  );
}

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
      `Another gateway (pid ${activeGateway.pid}) already owns this state directory; refusing to run automatic startup migrations or report the gateway ready. Stop it with "${formatRecoveryCommand("openclaw gateway stop", env)}" in an interactive terminal, or stop it where you started it. Then retry startup. To run both Gateways, choose a different OPENCLAW_STATE_DIR and port.`,
    );
  }
}
