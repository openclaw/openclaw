import { expressionBuilder, sql, type RawBuilder } from "kysely";
import { jsonRemovePaths } from "../../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../../../infra/sqlite-transaction.js";
import type { DB as OpenClawStateKyselyDatabase } from "../../../state/openclaw-state-db.generated.js";
import type { OpenClawStateDatabase } from "../../../state/openclaw-state-db.js";
import { projectSubagentRunForMaintenance } from "./subagent-delivery-state.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import { rowToSubagentRunRecord } from "./subagent-registry.store.codec.js";
import { hasParentStoreColumns } from "./subagent-registry.store.kernel.js";
import type { SubagentRunSqliteRow } from "./subagent-registry.store.row.js";
import type { SubagentRunMaintenanceRecord, SubagentRunRecord } from "./subagent-registry.types.js";
import { collectSubagentSessionReadKeys } from "./subagent-session-read-scope.js";

type SubagentRegistryDatabase = Pick<OpenClawStateKyselyDatabase, "subagent_runs">;
function parentStoreColumns(db: EngineConnection) {
  return hasParentStoreColumns(db)
    ? (["requester_store_path", "controller_store_path"] as const)
    : [
        sql.val<string | null>(null).as("requester_store_path"),
        sql.val<string | null>(null).as("controller_store_path"),
      ];
}

export function readSubagentRunRow(
  database: Pick<OpenClawStateDatabase, "db">,
  runId: string,
): SubagentRunSqliteRow | undefined {
  return executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<SubagentRegistryDatabase>(database.db)
      .selectFrom("subagent_runs")
      .selectAll()
      .where("run_id", "=", runId),
  ).rows[0];
}

export function readSubagentRun(
  database: OpenClawStateDatabase,
  runId: string,
): SubagentRunRecord | null {
  const row = readSubagentRunRow(database, runId);
  return row ? rowToSubagentRunRecord(row) : null;
}

type SubagentRegistryReadScope =
  | { kind: "session"; sessionKey: string }
  | { kind: "child"; sessionKey: string }
  | { kind: "runs"; runIds: readonly string[] };

function readSubagentRegistryRows(
  scope: SubagentRegistryReadScope | undefined,
  database: Pick<OpenClawStateDatabase, "db">,
  projection: "full" | "maintenance" = "full",
): SubagentRunSqliteRow[] {
  const { db } = database;
  const stateDb = getNodeSqliteKysely<SubagentRegistryDatabase>(db);
  let query = stateDb
    .selectFrom("subagent_runs")
    .select([
      "run_id",
      "child_session_key",
      "controller_session_key",
      "requester_session_key",
      ...parentStoreColumns(db),
      "created_at",
    ])
    .select(
      projection === "full" ? "payload_json" : subagentMaintenancePayload(db).as("payload_json"),
    );
  if (scope?.kind === "child") {
    query = query.where("child_session_key", "=", scope.sessionKey);
  } else if (scope?.kind === "runs") {
    query = query.where("run_id", "in", sqliteStringSet(scope.runIds));
  } else if (scope?.kind === "session") {
    query = query.where((eb) =>
      eb.or([
        eb("controller_session_key", "=", scope.sessionKey),
        eb("requester_session_key", "=", scope.sessionKey),
      ]),
    );
  }
  return executeSqliteQuerySync(db, query.orderBy("created_at", "asc").orderBy("run_id", "asc"))
    .rows;
}

const subagentRetainedPayloadPaths = [
  "$.task",
  "$.completion.resultText",
  "$.completion.fallbackResultText",
  "$.completion.terminalReply",
  "$.delivery.payload",
  "$.delivery.lastError",
  "$.execution.outcome.error",
  "$.collectorCompletion.structured",
  "$.collectorCompletion.schemaError",
  "$.outputSchema",
  "$.structuredOutput",
  "$.queuedLaunch",
];

// Keep duplicate envelopes for JSON.parse. The byte-length check rejects literal NUL
// without instr's character-by-character scan of every retained result.
function subagentMetadataPayload(db: EngineConnection): RawBuilder<string | null> {
  if (isPostgresSqlConnection(db)) {
    // JSON text can retain values jsonb cannot represent; maintenance keeps its full-reader fallback.
    return /* kysely-allow-raw: Guard the engine's JSON mutation without changing stored payload bytes. */ sql<
      string | null
    >`CASE WHEN pg_input_is_valid(payload_json, 'jsonb') THEN ${jsonRemovePaths(
      db,
      expressionBuilder<SubagentRegistryDatabase, "subagent_runs">().ref("payload_json"),
      subagentRetainedPayloadPaths.flatMap((path) => [
        sql.val(path),
        sql.val(`$.parentCompletion${path.slice(1)}`),
      ]),
    )} ELSE NULL END`;
  }
  return (
    /* kysely-allow-raw: omit retained bodies without selecting the first duplicate envelope. */
    sql<string | null>`CASE WHEN json_valid(payload_json)
      AND length(CAST(payload_json AS BLOB)) = length(CAST(printf('%s', payload_json) AS BLOB))
    THEN json_remove(payload_json, ${sql.join(subagentRetainedPayloadPaths.flatMap((path) => [path, `$.parentCompletion${path.slice(1)}`]))})
    ELSE NULL END`
  );
}

// Maintenance must send malformed/overdepth text to the original parser.
const subagentMaintenancePayload = (db: EngineConnection) =>
  /* kysely-allow-raw: preserve full-reader parsing when SQLite cannot trim the payload. */
  sql<string>`COALESCE(${subagentMetadataPayload(db)}, payload_json)`;

function loadScopedSubagentRuns(
  scope: Extract<SubagentRegistryReadScope, { kind: "session" | "child" }>,
  database: Pick<OpenClawStateDatabase, "db">,
): SubagentRunRecord[] {
  const normalizedScope = { ...scope, sessionKey: scope.sessionKey.trim() };
  if (!normalizedScope.sessionKey) {
    return [];
  }
  return readSubagentRegistryRows(normalizedScope, database).flatMap((row) => {
    const run = rowToSubagentRunRecord(row);
    return run ? [run] : [];
  });
}

export function loadSubagentRunsForSessionFromSqlite(
  sessionKey: string,
  database: Pick<OpenClawStateDatabase, "db">,
): SubagentRunRecord[] {
  return loadScopedSubagentRuns({ kind: "session", sessionKey }, database);
}

export function loadSubagentRunsForChildSessionFromSqlite(
  childSessionKey: string,
  database: Pick<OpenClawStateDatabase, "db">,
): SubagentRunRecord[] {
  return loadScopedSubagentRuns({ kind: "child", sessionKey: childSessionKey }, database);
}

export function loadSubagentRunsByIdsInDatabase(
  database: Pick<OpenClawStateDatabase, "db">,
  runIds: readonly string[],
): Map<string, SubagentRunRecord> {
  return decodeSubagentRegistryRows(
    runIds.length === 0 ? [] : readSubagentRegistryRows({ kind: "runs", runIds }, database),
    (entry) => entry,
  );
}

function decodeSubagentRegistryRows<T>(
  rows: Iterable<SubagentRunSqliteRow>,
  project: (entry: SubagentRunRecord) => T,
): Map<string, T> {
  const runs = new Map<string, T>();
  for (const row of rows) {
    const entry = rowToSubagentRunRecord(row);
    if (entry) {
      runs.set(entry.runId, project(entry));
    }
  }
  return runs;
}

/** Read the bounded projection needed by maintenance protection. */
export function loadSubagentMaintenanceRunsInDatabase(
  database: Pick<OpenClawStateDatabase, "db">,
): Map<string, SubagentRunMaintenanceRecord> {
  return decodeSubagentRegistryRows(
    readSubagentRegistryRows(undefined, database, "maintenance"),
    projectSubagentRunForMaintenance,
  );
}

/** Select identities and physical records in one snapshot, before codec filtering. */
export function loadSubagentRunsForSessionsInDatabase(
  database: Pick<OpenClawStateDatabase, "db">,
  sessionKeys: readonly string[],
  inMemoryRuns: Iterable<Pick<SubagentRunReadRecord, "childSessionKey" | "requesterSessionKey">>,
) {
  const { db } = database;
  const result = runSqliteReadSnapshotSync(db, () => {
    const stateDb = getNodeSqliteKysely<SubagentRegistryDatabase>(db);
    const identities = executeSqliteQuerySync(
      db,
      stateDb
        .selectFrom("subagent_runs")
        .select(["run_id", "child_session_key", "requester_session_key"])
        .orderBy("run_id", "asc"),
    ).rows;
    const selected = collectSubagentSessionReadKeys(
      sessionKeys,
      identities.map((row) => ({
        childSessionKey: row.child_session_key,
        requesterSessionKey: row.requester_session_key,
      })),
      inMemoryRuns,
    );
    // Preserve duplicate physical identities, including rows outside the selected tree.
    const selectedRunIds = new Set(
      identities
        .filter((row) => selected.has(row.child_session_key.trim()))
        .map((row) => row.run_id.trim()),
    );
    const runIds = identities
      .filter((row) => selectedRunIds.has(row.run_id.trim()))
      .map((row) => row.run_id);
    const runs = new Map<string, SubagentRunRecord>();
    const complete = runIds.length === identities.length;
    if (runIds.length) {
      const query = stateDb.selectFrom("subagent_runs").selectAll();
      const rows = executeSqliteQuerySync(
        db,
        (complete ? query : query.where("run_id", "in", sqliteStringSet(runIds)))
          .orderBy("created_at", "asc")
          .orderBy("run_id", "asc"),
      ).rows;
      for (const row of rows) {
        const entry = rowToSubagentRunRecord(row);
        if (entry) {
          runs.set(entry.runId, entry);
        }
      }
    }
    return { sessionKeys: selected, runIds, runs, complete };
  });
  return result;
}
