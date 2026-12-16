import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { runWithSqliteBusyTimeout } from "../infra/sqlite-busy-timeout.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../infra/sqlite-database-admission.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { AgentLeaseRowIdentity } from "./openclaw-agent-db-contract.js";
import {
  createAgentDatabaseLeaseStaleReasonReader,
  mayShareAgentDatabaseFile,
} from "./openclaw-agent-db-lease-provenance.js";
import { invalidateOpenClawAgentDatabaseValidation } from "./openclaw-agent-db-validation-cache.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import type { DB } from "./openclaw-state-db.generated.js";

const log = createSubsystemLogger("state/agent-db");

type AgentDatabaseLeaseRows = Pick<DB, "agent_database_leases">;

export function readAgentDatabaseLeases(database: EngineConnection, leaseId?: string) {
  const db = getNodeSqliteKysely<AgentDatabaseLeaseRows>(database);
  const query = db.selectFrom("agent_database_leases").selectAll();
  return executeSqliteQuerySync(
    database,
    leaseId === undefined ? query : query.where("lease_id", "=", leaseId),
  ).rows;
}

export function readActiveOpenClawAgentDatabaseLeasesInDatabase(database: EngineConnection) {
  const read = () => {
    if (!tableExists(database, "agent_database_leases")) {
      return [];
    }
    const staleReasonFor = createAgentDatabaseLeaseStaleReasonReader();
    return readAgentDatabaseLeases(database).filter((row) => !staleReasonFor(row));
  };
  return isPostgresSqlConnection(database) ? read() : runWithSqliteBusyTimeout(database, 250, read);
}

function agentDatabaseLeasePaths(database: EngineConnection): string[] {
  const db = getNodeSqliteKysely<AgentDatabaseLeaseRows>(database);
  return executeSqliteQuerySync(
    database,
    db.selectFrom("agent_database_leases").select("path").distinct(),
  ).rows.map((row) => row.path);
}

export function clearAgentDatabaseLeaseVerifications(
  database: EngineConnection,
  pathname: string,
  owner: "exited" | "unhealthy-close",
): void {
  for (const held of new Set([pathname, ...agentDatabaseLeasePaths(database)])) {
    if (mayShareAgentDatabaseFile(held, pathname)) {
      invalidateOpenClawAgentDatabaseValidation(held, "a lease release without a confirmed close");
      revokeSqliteDatabaseAdmissionsForPath(held, { keepFullVerification: owner === "exited" });
      if (owner === "unhealthy-close") {
        log.warn(
          `agent database lease released without a confirmed close; admission facts revoked: ${held}`,
        );
      }
    }
  }
}

export function releaseExitedOpenClawAgentDatabaseLeaseInDatabase(
  database: EngineConnection,
  receipt: AgentLeaseRowIdentity,
  outcome: "refused-before-open" | "unknown",
  onInvalidation?: () => void,
): void {
  const db = getNodeSqliteKysely<AgentDatabaseLeaseRows>(database);
  const row = readAgentDatabaseLeases(database, receipt.leaseId)[0];
  if (!row) {
    return;
  }
  if (
    row.agent_id !== receipt.agentId ||
    row.path !== receipt.path ||
    row.owner_pid !== receipt.ownerPid ||
    row.owner_start_time !== receipt.ownerStartTime
  ) {
    throw new Error("SQLite reclamation Worker lease cleanup receipt no longer matches");
  }
  if (outcome !== "refused-before-open") {
    onInvalidation?.();
    clearAgentDatabaseLeaseVerifications(database, receipt.path, "exited");
  }
  executeSqliteQuerySync(
    database,
    db.deleteFrom("agent_database_leases").where("lease_id", "=", receipt.leaseId),
  );
}
