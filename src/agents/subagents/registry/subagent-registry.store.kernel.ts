import { getPostgresPhysicalFacts } from "../../../infra/database-engine/physical-facts.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../../infra/sql-connection.js";
import { getCanonicalSqliteNamedIndexContracts } from "../../../infra/sqlite-schema-contract.js";
import { createSqliteSchemaEnsurer } from "../../../infra/sqlite-schema-ensure.js";
import { getAdmittedSqliteSchemaFacts } from "../../../infra/sqlite-schema-facts.js";
import { parseAgentSessionKey } from "../../../routing/session-key.js";
import { recordSessionStateEventsInDatabase } from "../../../sessions/session-state-events.kernel.js";
import type { OpenClawStateDatabase } from "../../../state/openclaw-state-db-contract.js";
import { ensureColumn, readTableColumns } from "../../../state/openclaw-state-db-schema-helpers.js";
import type { DB as OpenClawStateKyselyDatabase } from "../../../state/openclaw-state-db.generated.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../../../state/openclaw-state-schema.js";
import { rowToSubagentRunRecord } from "./subagent-registry.store.codec.js";
import type { SubagentRunSqliteWriteRow } from "./subagent-registry.store.row.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

type SubagentRegistryDatabase = Pick<OpenClawStateKyselyDatabase, "subagent_runs">;
const MAX_SUBAGENT_UPSERT_ROWS = 128;
const MAX_SUBAGENT_DELETE_ROWS = 16;
const SUBAGENT_MAINTENANCE_INDEX_NAME = "idx_subagent_runs_maintenance_protected";
let cachedMaintenanceIndexSql: string | undefined;

function getSubagentMaintenanceIndexSql(): string {
  if (cachedMaintenanceIndexSql !== undefined) {
    return cachedMaintenanceIndexSql;
  }
  const contract = getCanonicalSqliteNamedIndexContracts(OPENCLAW_STATE_SCHEMA_SQL).find(
    (index) => index.name === SUBAGENT_MAINTENANCE_INDEX_NAME,
  );
  if (!contract) {
    throw new Error(`Missing canonical index definition for ${SUBAGENT_MAINTENANCE_INDEX_NAME}`);
  }
  const create = contract.unique
    ? "CREATE UNIQUE INDEX IF NOT EXISTS"
    : "CREATE INDEX IF NOT EXISTS";
  cachedMaintenanceIndexSql = `${create} ${contract.name} ${contract.definition};`;
  return cachedMaintenanceIndexSql;
}

const ensureSubagentMaintenanceIndex = createSqliteSchemaEnsurer(getSubagentMaintenanceIndexSql, {
  tables: [],
  indexes: [SUBAGENT_MAINTENANCE_INDEX_NAME],
});

export function hasParentStoreColumns(db: EngineConnection): boolean {
  const schema = getPostgresPhysicalFacts(db) ?? getAdmittedSqliteSchemaFacts(db);
  if (!schema) {
    throw new Error("Subagent rows require admitted schema facts");
  }
  const columns = readTableColumns(db, "subagent_runs");
  return columns.has("requester_store_path") && columns.has("controller_store_path");
}

export function hasMaintenanceProtectedColumn(db: EngineConnection): boolean {
  const schema = getPostgresPhysicalFacts(db) ?? getAdmittedSqliteSchemaFacts(db);
  if (!schema) {
    throw new Error("Subagent rows require admitted schema facts");
  }
  return readTableColumns(db, "subagent_runs").has("maintenance_protected");
}

export function writeSubagentRunValuesInDatabase(
  database: OpenClawStateDatabase,
  values: readonly SubagentRunSqliteWriteRow[],
  deleteRunIds: readonly string[],
  removal?: { reason: string; terminalRows?: ReadonlyMap<string, SubagentRunRecord> },
): void {
  const { db } = database;
  const stateDb = getNodeSqliteKysely<SubagentRegistryDatabase>(db);
  if (values.length > 0 && !hasParentStoreColumns(db)) {
    ensureColumn(db, "subagent_runs", "requester_store_path TEXT");
    ensureColumn(db, "subagent_runs", "controller_store_path TEXT");
  }
  let includeMaintenanceProtected = hasMaintenanceProtectedColumn(db);
  if (values.length > 0 && !isPostgresSqlConnection(db)) {
    if (!includeMaintenanceProtected) {
      ensureColumn(db, "subagent_runs", "maintenance_protected INTEGER");
      includeMaintenanceProtected = true;
    }
    ensureSubagentMaintenanceIndex(db);
  }
  for (let offset = 0; offset < values.length; offset += MAX_SUBAGENT_UPSERT_ROWS) {
    const slice = values.slice(offset, offset + MAX_SUBAGENT_UPSERT_ROWS);
    if (includeMaintenanceProtected) {
      const batch = slice.map((row) => ({
        run_id: row.run_id,
        child_session_key: row.child_session_key,
        controller_session_key: row.controller_session_key,
        requester_session_key: row.requester_session_key,
        requester_store_path: row.requester_store_path,
        controller_store_path: row.controller_store_path,
        maintenance_protected: row.maintenance_protected ?? null,
        created_at: row.created_at,
        payload_json: row.payload_json,
      }));
      executeSqliteQuerySync(
        db,
        stateDb
          .insertInto("subagent_runs")
          .values(batch)
          .onConflict((conflict) =>
            conflict.column("run_id").doUpdateSet((eb) => ({
              child_session_key: eb.ref("excluded.child_session_key"),
              controller_session_key: eb.ref("excluded.controller_session_key"),
              requester_session_key: eb.ref("excluded.requester_session_key"),
              requester_store_path: eb.ref("excluded.requester_store_path"),
              controller_store_path: eb.ref("excluded.controller_store_path"),
              maintenance_protected: eb.ref("excluded.maintenance_protected"),
              created_at: eb.ref("excluded.created_at"),
              payload_json: eb.ref("excluded.payload_json"),
            })),
          ),
      );
    } else {
      const batch = slice.map((row) => ({
        run_id: row.run_id,
        child_session_key: row.child_session_key,
        controller_session_key: row.controller_session_key,
        requester_session_key: row.requester_session_key,
        requester_store_path: row.requester_store_path,
        controller_store_path: row.controller_store_path,
        created_at: row.created_at,
        payload_json: row.payload_json,
      }));
      executeSqliteQuerySync(
        db,
        stateDb
          .insertInto("subagent_runs")
          .values(batch)
          .onConflict((conflict) =>
            conflict.column("run_id").doUpdateSet((eb) => ({
              child_session_key: eb.ref("excluded.child_session_key"),
              controller_session_key: eb.ref("excluded.controller_session_key"),
              requester_session_key: eb.ref("excluded.requester_session_key"),
              requester_store_path: eb.ref("excluded.requester_store_path"),
              controller_store_path: eb.ref("excluded.controller_store_path"),
              created_at: eb.ref("excluded.created_at"),
              payload_json: eb.ref("excluded.payload_json"),
            })),
          ),
      );
    }
  }
  const now = Date.now();
  for (let offset = 0; offset < deleteRunIds.length; offset += MAX_SUBAGENT_DELETE_ROWS) {
    const removed = executeSqliteQuerySync(
      db,
      stateDb
        .deleteFrom("subagent_runs")
        .where("run_id", "in", deleteRunIds.slice(offset, offset + MAX_SUBAGENT_DELETE_ROWS))
        .returningAll(),
    ).rows;
    recordSessionStateEventsInDatabase(
      db,
      removed.map((row) => {
        const entry = removal?.terminalRows?.get(row.run_id) ?? rowToSubagentRunRecord(row);
        const delivery = entry?.delivery;
        const outcome =
          delivery?.status === "delivered" || delivery?.status === "suspended"
            ? delivery.status
            : "discarded";
        return {
          now,
          event: {
            kind: "child_delivery_removed" as const,
            actorType: "system" as const,
            sessionKey: row.requester_session_key,
            sessionId: entry?.completionRequesterSessionId,
            agentId:
              entry?.requesterAgentId ??
              parseAgentSessionKey(row.requester_session_key)?.agentId ??
              "main",
            runId: row.run_id,
            summary: `Subagent delivery ${outcome}; registry row removed`,
            payload: {
              outcome,
              reason:
                delivery?.discardReason ??
                delivery?.suspendedReason ??
                removal?.reason ??
                "owner_released",
              previousStatus: delivery?.status,
              childSessionKey: row.child_session_key,
              deliveredAt: delivery?.deliveredAt,
              suspendedAt: delivery?.suspendedAt,
              lastError: delivery?.lastError ?? delivery?.discardedPayloadSummary?.lastError,
            },
          },
        };
      }),
    );
  }
}
