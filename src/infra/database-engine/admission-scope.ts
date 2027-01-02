import {
  getEnvironmentData,
  isMainThread,
  setEnvironmentData,
  threadId,
} from "node:worker_threads";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { getOpenClawDatabaseMaintenanceScope } from "../../state/openclaw-state-maintenance-context.js";

export type DatabaseProcessRole = "gateway" | "cli-oneshot";

const CLI_WORKER_ORIGIN = "openclaw.database.cliWorkerOrigin";
const processRole = resolveGlobalSingleton(
  Symbol.for("openclaw.databaseProcessRole"),
  (): { role?: DatabaseProcessRole } => ({}),
);

export function installDatabaseProcessRole(role: DatabaseProcessRole): void {
  if (processRole.role && processRole.role !== role) {
    throw new Error(`Database process role is already ${processRole.role}; cannot become ${role}`);
  }
  processRole.role ??= role;
  if (isMainThread && role === "cli-oneshot") {
    setEnvironmentData(CLI_WORKER_ORIGIN, true);
  }
}

export function isOneShotCliWorker(): boolean {
  return !isMainThread && getEnvironmentData(CLI_WORKER_ORIGIN) === true;
}

export function getDatabaseProcessRole(): DatabaseProcessRole | undefined {
  return processRole.role;
}

/** Whether synchronous database work here would hold up the Gateway's other chats. */
export function isGatewayMainThread(): boolean {
  return (
    threadId === 0 &&
    processRole.role === "gateway" &&
    !getOpenClawDatabaseMaintenanceScope()?.ownsSchemaMaintenance
  );
}

let admissionDepth = 0;

export function withEngineStoreAdmission<T>(operation: () => T): T {
  admissionDepth += 1;
  try {
    const result = operation();
    if (isPromiseLike(result)) {
      throw new Error("Database engine admission must remain synchronous");
    }
    return result;
  } finally {
    admissionDepth -= 1;
  }
}

export function assertEngineStoreExecutionAllowed(): void {
  if (threadId === 0 && admissionDepth === 0 && processRole.role !== "cli-oneshot") {
    const maintenance = getOpenClawDatabaseMaintenanceScope();
    if (maintenance?.ownsSchemaMaintenance) {
      maintenance.assertAdmissionLifecycle();
      return;
    }
    throw new Error(
      "PostgreSQL connections must run in a worker; only synchronous admission, migrations, and CLI one-shots may run on the main thread",
    );
  }
}
