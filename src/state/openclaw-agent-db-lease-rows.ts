import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../infra/sqlite-database-admission.js";
import { assertExistingDatabaseIdentity } from "../infra/sqlite-worker-identity.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { OpenClawAgentDatabaseWorkerLeaseReceipt } from "./openclaw-agent-db-contract.js";
import { mayShareAgentDatabaseFile } from "./openclaw-agent-db-lease-provenance.js";
import { invalidateOpenClawAgentDatabaseValidation } from "./openclaw-agent-db-validation-cache.js";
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

export type StoppedPreparingPeer = {
  kind: "stopped-preparing-postgres-peer";
  peerLeaseId: string;
  primary: OpenClawAgentDatabaseWorkerLeaseReceipt;
  physicalIdentity: string;
  birthtime: string;
};

export function releaseExitedOpenClawAgentDatabaseLeaseInDatabase(
  database: EngineConnection,
  receipt: OpenClawAgentDatabaseWorkerLeaseReceipt,
  outcome: "refused-before-open" | "unknown" | StoppedPreparingPeer,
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
  if (typeof outcome === "object" && outcome.kind === "stopped-preparing-postgres-peer") {
    const primary = outcome.primary;
    const live = readAgentDatabaseLeases(database, primary.leaseId)[0];
    if (
      outcome.peerLeaseId !== receipt.leaseId ||
      primary.leaseId === receipt.leaseId ||
      primary.agentId !== receipt.agentId ||
      primary.path !== receipt.path ||
      primary.ownerPid !== receipt.ownerPid ||
      primary.ownerStartTime !== receipt.ownerStartTime ||
      primary.sharedStatePath !== receipt.sharedStatePath ||
      primary.sharedStateIdentity !== receipt.sharedStateIdentity ||
      !live ||
      live.agent_id !== primary.agentId ||
      live.path !== primary.path ||
      live.owner_pid !== primary.ownerPid ||
      live.owner_start_time !== primary.ownerStartTime ||
      !(live.opened_at > 0) ||
      live.provenance !== row.provenance
    ) {
      throw new Error("Stopped peer reclamation lost its original primary or peer lease");
    }
    assertExistingDatabaseIdentity(
      primary.path,
      `file:${outcome.physicalIdentity}`,
      outcome.birthtime,
    );
  } else if (outcome !== "refused-before-open") {
    onInvalidation?.();
    clearAgentDatabaseLeaseVerifications(database, receipt.path, "exited");
  }
  executeSqliteQuerySync(
    database,
    db.deleteFrom("agent_database_leases").where("lease_id", "=", receipt.leaseId),
  );
}
