import { existsSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { createSqliteTableContractReader } from "../infra/sqlite-schema-contract.js";
import { SqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
import {
  extractSqliteTableSchema,
  normalizeSqlWhitespace,
  quoteSqliteIdentifier,
} from "../infra/sqlite-schema-sql.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import {
  canRepairLegacyAuditEventsSchema,
  hasCanonicalAuditEventsSchema,
} from "./openclaw-state-db-audit-migration.js";
import {
  CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION,
  OPENCLAW_STATE_STRICT_SCHEMA_VERSION,
  MEETING_TRANSCRIPT_START_TIME_SCHEMA_VERSION,
  type OpenClawStateDatabaseSchemaMigration,
} from "./openclaw-state-db-contract.js";
import * as operatorApprovalMigration from "./openclaw-state-db-operator-approval-migration.js";
import {
  ensureColumn,
  tableExists,
  tableHasColumn,
  tablePrimaryKeyColumns,
} from "./openclaw-state-db-schema-helpers.js";
import { OpenClawStateDatabaseSchemaMigrationRequiredError } from "./openclaw-state-db-schema-migration-required.js";
import { FOLDED_SINGLETON_STATE_TABLES_V12 } from "./openclaw-state-db-schema-v12-foldin.js";
import { STATE_CURSOR_TABLES_V22 } from "./openclaw-state-db-schema-v22-columns.js";
import { needsPublicationDraftMigration } from "./openclaw-state-db-schema-v28-publication.js";
import { TEMPLATE_STATE_TABLE_RENAMES } from "./openclaw-state-db-schema-v36-template-names.js";
import { readStateSchemaContentVersion } from "./openclaw-state-db-schema-version.js";
import * as sessionWatchMigration from "./openclaw-state-db-session-watch-migration.js";
import {
  hasRecognizedRetiredCommitmentsSchema,
  RETIRED_COMMITMENTS_SCHEMA_VERSION,
  RETIRED_DEAD_STATE_TABLES_V10,
  RETIRED_SKILL_CURATOR_TABLES_V11,
} from "./openclaw-state-db-table-retirements.js";
import {
  resolveOpenClawAgentDatabaseStoredPath,
  resolveOpenClawStateDirForDatabasePath,
} from "./openclaw-state-db.paths.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";

/** Decode historical BLOB values in typed columns before migration readers consume them. */
export function normalizeSqliteText(db: DatabaseSync): void {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name IN (SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND strict = 0) ORDER BY rowid",
    )
    // SAFETY: the statement fixes the column names and types of each row.
    .all() as Array<{ name: string }>;
  // STRICT typed columns cannot contain historical BLOBs. Modern admission stays catalog-only.
  if (tables.length === 0) {
    return;
  }
  // Keys and references must settle together, or retain their original storage classes.
  // SAFETY: PRAGMA foreign_keys returns one row with its integer foreign_keys setting.
  const { foreign_keys: foreignKeys } = db.prepare("PRAGMA foreign_keys").get() as {
    foreign_keys: number;
  };
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    runSqliteImmediateTransactionSync(db, () => {
      const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
      for (const { name } of tables) {
        // SAFETY: table_xinfo fixes the names and types of these catalog columns.
        const columns = db.prepare(`PRAGMA table_xinfo(${quote(name)})`).all() as Array<{
          name: string;
          type: string;
          hidden: number;
        }>;
        for (const column of columns) {
          // Declared BLOB and typeless columns may hold real bytes.
          if (column.hidden !== 0 || column.type === "" || /BLOB/iu.test(column.type)) {
            continue;
          }
          const c = quote(column.name);
          // An unchanged predecessor may have lazy FTS triggers for newer columns.
          // Do not compile their UPDATE programs unless this column needs conversion.
          if (
            !db.prepare(`SELECT 1 FROM ${quote(name)} WHERE typeof(${c}) = 'blob' LIMIT 1`).get()
          ) {
            continue;
          }
          // Preserve SQLite's constraint diagnostic, including the conflicting table and key.
          db.prepare(
            `UPDATE ${quote(name)} SET ${c} = CAST(${c} AS TEXT) WHERE typeof(${c}) = 'blob'`,
          ).run();
        }
      }
    });
  } finally {
    db.exec(`PRAGMA foreign_keys = ${foreignKeys ? "ON" : "OFF"}`);
  }
}

type StateMigrationKind = OpenClawStateDatabaseSchemaMigration["kind"];

/** Tables whose existing read contracts can change before this migration completes. */
export const STATE_SCHEMA_MIGRATION_READ_TABLES: Record<StateMigrationKind, readonly string[]> = {
  "agent-databases-composite-primary-key": ["agent_databases"],
  "audit-events-v2": ["audit_events", "audit_identity_keys"],
  "commitments-retirement-v7": ["commitments"],
  "worker-placement-execution-mode-v8": ["worker_session_placements"],
  "agent-databases-relative-paths-v9": ["agent_databases"],
  "state-table-retirement-v10": RETIRED_DEAD_STATE_TABLES_V10,
  "state-table-retirement-v11": RETIRED_SKILL_CURATOR_TABLES_V11,
  "singleton-state-foldin-v12": ["config_machine_state", ...FOLDED_SINGLETON_STATE_TABLES_V12],
  "state-consolidation-v13": [
    "cron_jobs",
    "subagent_runs",
    "workspace_setup_state",
    "workspace_attestations",
    "workspace_generated_bootstrap_hashes",
    "auth_profile_stores",
    "auth_profile_state",
    "installed_plugin_index",
    "config_machine_state",
    "diagnostic_events",
  ],
  "creator-namespace-v14": ["cron_jobs"],
  "conversation-binding-targets-v15": ["current_conversation_bindings"],
  "prepared-worker-ownership-v17": ["worker_environments"],
  "github-publication-requester-authority-v18": [
    "github_publication_session_lifecycles",
    "github_repository_publication_requests",
  ],
  "meeting-transcript-start-time": ["meeting_transcript_sessions"],
  "portable-identity-columns-v22": ["acp_sessions", ...STATE_CURSOR_TABLES_V22],
  "task-run-indexes-v24": [],
  "subagent-operator-recovery-v25": [],
  "session-state-head-layout-v26": [],
  "state-write-indexes-v27": [],
  "github-publication-draft-v28": [
    "github_publication_requests",
    "github_personal_publication_requests",
    "github_repository_publication_requests",
  ],
  "local-client-credentials-v29": [
    "device_identities",
    "device_auth_tokens",
    "gateway_origin_device_tokens",
    "exec_approvals_config",
  ],
  "predicate-columns-v21": [
    "meeting_transcript_sessions",
    "meeting_transcript_summaries",
    "delivery_queue_entries",
  ],
  "automation-policy-fence-v30": ["cron_jobs"],
  "local-workspace-manifests-v31": [
    "local_workspace_projections",
    "local_workspace_manifest_nodes",
  ],
  "local-workspace-cas-v35": [
    "local_workspace_projections",
    "local_workspace_tree_packs",
    "local_workspace_source_path_sets",
  ],
  "template-names-v36": [...TEMPLATE_STATE_TABLE_RENAMES.flat(), "agent_provenance"],
  "worker-resource-receipts-v37": ["worker_environments"],
  "repository-disk-authority-v38": [
    "session_repository_workspaces",
    "worker_workspace_pending_results",
  ],
  "operator-approvals-system-agent": ["operator_approvals"],
  "session-watch-cursor-provenance-v4": ["session_watch_cursors"],
  // STRICT migration can rebuild every ordinary table in the canonical schema.
  "strict-tables-v3": OPENCLAW_STATE_SCHEMA_SQL.split("\n").flatMap((line) => {
    const table = /^CREATE TABLE IF NOT EXISTS (\w+) \(/u.exec(line)?.[1];
    return table ? [table] : [];
  }),
};

// Unreleased transient history, and retired node pairing tables that never had a shipped writer.
export const LEGACY_STATE_TABLES = [
  ["database", "verifications"].join("_"),
  "node_pairing_pending",
  "node_pairing_paired",
] as const;

export function dropLegacyStateTables(db: DatabaseSync): void {
  // Drop, do not migrate.
  for (const table of LEGACY_STATE_TABLES) {
    db.exec(`DROP TABLE IF EXISTS ${table};`);
  }
}

export function migrateWorkerPlacementExecutionModeSchema(
  db: DatabaseSync,
  previousVersion: number,
): boolean {
  if (previousVersion >= 8 || !tableExists(db, "worker_session_placements")) {
    return false;
  }
  for (const definition of [
    "execution_mode TEXT",
    "terminal_reason TEXT",
    "terminal_at_ms INTEGER",
  ]) {
    ensureColumn(db, "worker_session_placements", definition);
  }
  const placementSchema = extractSqliteTableSchema(
    getOpenClawStatePredecessorSchema(8),
    "worker_session_placements",
    { errorMessage: "Canonical worker placement schema block is missing" },
  );
  const canonical = openNodeSqliteDatabase(":memory:");
  let canonicalColumns: string[];
  try {
    canonical.exec(placementSchema);
    canonicalColumns = (
      canonical.prepare("PRAGMA table_xinfo(worker_session_placements)").all() as Array<{
        hidden: number;
        name: string;
      }>
    )
      .filter((column) => column.hidden === 0)
      .map((column) => column.name);
  } finally {
    canonical.close();
  }
  const currentColumns = (
    db.prepare("PRAGMA table_xinfo(worker_session_placements)").all() as Array<{
      hidden: number;
      name: string;
    }>
  )
    .filter((column) => column.hidden === 0)
    .map((column) => column.name);
  const expected = new Set(canonicalColumns);
  if (
    currentColumns.length !== canonicalColumns.length ||
    currentColumns.some((column) => !expected.has(column))
  ) {
    throw new Error("OpenClaw v7 worker placement columns are not canonical");
  }
  const unexpectedObjects = db
    .prepare(
      `SELECT type, name
         FROM sqlite_schema
        WHERE tbl_name = 'worker_session_placements'
          AND type IN ('index', 'trigger')
          AND sql IS NOT NULL
          AND name NOT IN (
            'idx_worker_session_placements_session_key',
            'idx_worker_session_placements_reconcile',
            'idx_worker_session_placements_environment'
          )`,
    )
    .all();
  if (unexpectedObjects.length > 0) {
    throw new Error("OpenClaw v7 worker placement schema has unsupported attached objects");
  }
  const migrationTable = "worker_session_placements_migration_v8";
  if (tableExists(db, migrationTable)) {
    throw new Error(`OpenClaw worker placement migration table already exists: ${migrationTable}`);
  }
  const migrationSchema = placementSchema.replace(
    "CREATE TABLE IF NOT EXISTS worker_session_placements",
    `CREATE TABLE ${migrationTable}`,
  );
  const columns = canonicalColumns.map(quoteSqliteIdentifier).join(", ");
  db.exec(migrationSchema);
  db.exec(
    `INSERT INTO ${migrationTable} (${columns}) SELECT ${columns} FROM worker_session_placements;`,
  );
  db.exec("DROP TABLE worker_session_placements;");
  db.exec(`ALTER TABLE ${migrationTable} RENAME TO worker_session_placements;`);
  return true;
}

function isDefaultAgentDatabasePath(pathname: string, agentId: string): boolean {
  const agentDir = path.dirname(pathname);
  const agentIdDir = path.dirname(agentDir);
  return (
    path.basename(pathname) === "openclaw-agent.sqlite" &&
    path.basename(agentDir) === "agent" &&
    path.basename(agentIdDir) === agentId &&
    path.basename(path.dirname(agentIdDir)) === "agents"
  );
}

export type AgentDatabasePathMigrationSummary = {
  relativized: number;
  reanchored: string[];
  deleted: string[];
  preserved: number;
};

export function migrateAgentDatabaseRelativePaths(
  db: DatabaseSync,
  previousVersion: number,
  databasePath: string,
): AgentDatabasePathMigrationSummary {
  if (previousVersion >= 9 || !tableExists(db, "agent_databases")) {
    return { relativized: 0, reanchored: [], deleted: [], preserved: 0 };
  }
  const rows = db.prepare("SELECT agent_id, path FROM agent_databases").all();
  const updatePath = db.prepare(
    "UPDATE agent_databases SET path = ? WHERE agent_id = ? AND path = ?",
  );
  const deletePath = db.prepare("DELETE FROM agent_databases WHERE agent_id = ? AND path = ?");
  const hasPath = db.prepare(
    "SELECT 1 FROM agent_databases WHERE agent_id = ? AND path = ? LIMIT 1",
  );
  const retainNewerFacts = db.prepare(`
    UPDATE agent_databases AS canonical
       SET schema_version = source.schema_version,
           last_seen_at = source.last_seen_at,
           size_bytes = source.size_bytes
      FROM agent_databases AS source
     WHERE canonical.agent_id = ? AND canonical.path = ?
       AND source.agent_id = canonical.agent_id AND source.path = ?
       AND source.last_seen_at > canonical.last_seen_at
  `);
  let relativized = 0;
  const reanchored: string[] = [];
  const deleted: string[] = [];
  for (const row of rows) {
    const agentId = row.agent_id;
    const registeredPath = row.path;
    if (typeof agentId !== "string" || typeof registeredPath !== "string") {
      throw new Error("OpenClaw v8 agent database registry paths are not canonical");
    }
    if (!path.isAbsolute(registeredPath)) {
      continue;
    }
    const storedPath = resolveOpenClawAgentDatabaseStoredPath(databasePath, registeredPath);
    if (!path.isAbsolute(storedPath)) {
      if (hasPath.get(agentId, storedPath)) {
        // Namespace aliases can converge before the foreign-path repair pass.
        retainNewerFacts.run(agentId, storedPath, registeredPath);
        deletePath.run(agentId, registeredPath);
        deleted.push(registeredPath);
      } else {
        updatePath.run(storedPath, agentId, registeredPath);
        relativized += 1;
      }
    }
  }
  const stateDir = resolveOpenClawStateDirForDatabasePath(databasePath);
  for (const row of rows) {
    const agentId = row.agent_id;
    const registeredPath = row.path;
    if (
      typeof agentId !== "string" ||
      typeof registeredPath !== "string" ||
      !path.isAbsolute(registeredPath) ||
      !path.isAbsolute(resolveOpenClawAgentDatabaseStoredPath(databasePath, registeredPath))
    ) {
      continue;
    }
    const absolutePath = path.resolve(registeredPath);
    if (isDefaultAgentDatabasePath(absolutePath, agentId)) {
      const counterpartAbsolute = path.join(
        stateDir,
        "agents",
        agentId,
        "agent",
        "openclaw-agent.sqlite",
      );
      const counterpartStored = resolveOpenClawAgentDatabaseStoredPath(
        databasePath,
        counterpartAbsolute,
      );
      if (hasPath.get(agentId, counterpartStored)) {
        // The same agent already owns its in-root canonical registration. Keeping a second
        // default-layout registration guarantees duplicate canonical session keys on every list.
        deletePath.run(agentId, registeredPath);
        deleted.push(registeredPath);
      } else if (existsSync(counterpartAbsolute)) {
        // Re-anchor a copied or moved state directory onto its copied database instead of
        // deleting the registration or leaving it dangling at the source root.
        updatePath.run(counterpartStored, agentId, registeredPath);
        reanchored.push(registeredPath);
      }
    }
  }
  return {
    relativized,
    reanchored,
    deleted,
    preserved: rows.length - relativized - reanchored.length - deleted.length,
  };
}

export function assertCanonicalAgentDatabasesPrimaryKey(db: DatabaseSync, pathname: string): void {
  if (!tableExists(db, "agent_databases")) {
    return;
  }
  const primaryKey = tablePrimaryKeyColumns(db, "agent_databases");
  if (primaryKey.length !== 2 || primaryKey[0] !== "agent_id" || primaryKey[1] !== "path") {
    throw new SqliteSchemaMismatchError(
      `OpenClaw state database ${pathname} has an unsupported agent database registry schema. Upgrades from pre-July-2026 state are no longer migrated; restore a backup produced by a July 2026 or newer release before retrying.`,
    );
  }
}

export function repairLegacyGatewayRestartHandoffsForStrictMigration(db: DatabaseSync): void {
  if (!tableExists(db, "gateway_restart_handoff")) {
    return;
  }
  // Schema v2 accepted fractional performance-clock values in INTEGER-affinity columns.
  // Expired handoffs are transient; retain live rows by canonicalizing only those REAL cells.
  db.prepare("DELETE FROM gateway_restart_handoff WHERE expires_at <= ?").run(Date.now());
  db.exec(`
    UPDATE gateway_restart_handoff
    SET
      restart_trace_started_at = CASE
        WHEN typeof(restart_trace_started_at) = 'real'
          THEN CAST(restart_trace_started_at AS INTEGER)
        ELSE restart_trace_started_at
      END,
      restart_trace_last_at = CASE
        WHEN typeof(restart_trace_last_at) = 'real'
          THEN CAST(restart_trace_last_at AS INTEGER)
        ELSE restart_trace_last_at
      END
    WHERE typeof(restart_trace_started_at) = 'real'
       OR typeof(restart_trace_last_at) = 'real';
  `);
}

export function assertCanonicalStateSchemaShape(db: DatabaseSync, pathname: string): void {
  const readerFloor =
    createSqliteTableContractReader(db)("config_machine_state")?.definition?.columns.get(
      "min_reader",
    );
  if (readerFloor !== undefined && readerFloor !== normalizeSqlWhitespace("min_reader INTEGER")) {
    throw new SqliteSchemaMismatchError(
      `OpenClaw state database ${pathname} has a noncanonical config_machine_state.min_reader column; restore the canonical INTEGER reader floor before retrying.`,
    );
  }
  operatorApprovalMigration.assertCanonicalOperatorApprovalKinds(db, pathname);
  assertCanonicalAgentDatabasesPrimaryKey(db, pathname);
  if (!hasCanonicalAuditEventsSchema(db)) {
    if (canRepairLegacyAuditEventsSchema(db)) {
      throw new OpenClawStateDatabaseSchemaMigrationRequiredError("audit-events-v2", pathname);
    }
    throw new SqliteSchemaMismatchError(
      `OpenClaw state database ${pathname} has a noncanonical audit event schema that cannot be repaired automatically; restore the canonical audit_events shape before retrying.`,
    );
  }
}

/**
 * Detect migrations against a caller-owned handle.
 *
 * Registry discovery runs this per lookup while already holding a state
 * connection; opening a second one there made reads scale with row count.
 */
export function detectOpenClawStateDatabaseSchemaMigrationsFromDatabase(
  db: DatabaseSync,
  pathname: string,
): OpenClawStateDatabaseSchemaMigration[] {
  assertCanonicalAgentDatabasesPrimaryKey(db, pathname);
  const migrations: OpenClawStateDatabaseSchemaMigration[] = [];
  const userVersion = readStateSchemaContentVersion(db);
  if (
    userVersion < RETIRED_COMMITMENTS_SCHEMA_VERSION &&
    tableExists(db, "commitments") &&
    hasRecognizedRetiredCommitmentsSchema(db)
  ) {
    migrations.push({ kind: "commitments-retirement-v7", path: pathname });
  }
  if (userVersion === 7 && tableExists(db, "worker_session_placements")) {
    migrations.push({ kind: "worker-placement-execution-mode-v8", path: pathname });
  }
  if (userVersion === 8 && tableExists(db, "agent_databases")) {
    migrations.push({ kind: "agent-databases-relative-paths-v9", path: pathname });
  }
  if (
    userVersion < 10 &&
    RETIRED_DEAD_STATE_TABLES_V10.some((tableName) => tableExists(db, tableName))
  ) {
    migrations.push({ kind: "state-table-retirement-v10", path: pathname });
  }
  if (
    userVersion < 11 &&
    RETIRED_SKILL_CURATOR_TABLES_V11.some((tableName) => tableExists(db, tableName))
  ) {
    migrations.push({ kind: "state-table-retirement-v11", path: pathname });
  }
  if (
    userVersion < 12 &&
    FOLDED_SINGLETON_STATE_TABLES_V12.some((tableName) => tableExists(db, tableName))
  ) {
    migrations.push({ kind: "singleton-state-foldin-v12", path: pathname });
  }
  if (
    userVersion < 13 &&
    (tableHasColumn(db, "cron_jobs", "schedule_kind") ||
      tableHasColumn(db, "subagent_runs", "task") ||
      tableExists(db, "workspace_attestations") ||
      tableExists(db, "installed_plugin_index") ||
      tableExists(db, "auth_profile_stores"))
  ) {
    migrations.push({ kind: "state-consolidation-v13", path: pathname });
  }
  if (userVersion < 14 && tableExists(db, "cron_jobs")) {
    migrations.push({ kind: "creator-namespace-v14", path: pathname });
  }
  if (
    userVersion < 15 &&
    (tableHasColumn(db, "current_conversation_bindings", "target_agent_id") ||
      tableHasColumn(db, "current_conversation_bindings", "target_session_id"))
  ) {
    migrations.push({ kind: "conversation-binding-targets-v15", path: pathname });
  }
  if (
    userVersion < 17 &&
    tableExists(db, "worker_environments") &&
    !tableHasColumn(db, "worker_environments", "preparation_consumed_at_ms")
  ) {
    migrations.push({ kind: "prepared-worker-ownership-v17", path: pathname });
  }
  if (
    userVersion < 18 &&
    ["github_publication_session_lifecycles", "github_repository_publication_requests"].some(
      (table) => tableExists(db, table) && !tableHasColumn(db, table, "requester_authority_json"),
    )
  ) {
    migrations.push({ kind: "github-publication-requester-authority-v18", path: pathname });
  }
  if (
    userVersion < 21 &&
    ["meeting_transcript_sessions", "meeting_transcript_summaries", "delivery_queue_entries"].some(
      (table) => tableExists(db, table),
    )
  ) {
    migrations.push({ kind: "predicate-columns-v21", path: pathname });
  }
  if (
    userVersion < 22 &&
    ["acp_sessions", ...STATE_CURSOR_TABLES_V22].some((table) => tableExists(db, table))
  ) {
    migrations.push({ kind: "portable-identity-columns-v22", path: pathname });
  }
  if (
    userVersion < MEETING_TRANSCRIPT_START_TIME_SCHEMA_VERSION &&
    tableExists(db, "meeting_transcript_sessions")
  ) {
    migrations.push({ kind: "meeting-transcript-start-time", path: pathname });
  }
  if (userVersion < 24 && tableExists(db, "task_runs")) {
    migrations.push({ kind: "task-run-indexes-v24", path: pathname });
  }
  if (userVersion < 25) {
    migrations.push({ kind: "subagent-operator-recovery-v25", path: pathname });
  }
  if (userVersion < 26 && tableExists(db, "session_state_heads")) {
    migrations.push({ kind: "session-state-head-layout-v26", path: pathname });
  }
  if (userVersion < 27) {
    migrations.push({ kind: "state-write-indexes-v27", path: pathname });
  }
  if (userVersion < 28 || needsPublicationDraftMigration(db)) {
    migrations.push({ kind: "github-publication-draft-v28", path: pathname });
  }
  if (userVersion < CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION) {
    migrations.push({ kind: "local-client-credentials-v29", path: pathname });
  }
  if (userVersion < 30) {
    migrations.push({ kind: "automation-policy-fence-v30", path: pathname });
  }
  if (userVersion < 31) {
    migrations.push({ kind: "local-workspace-manifests-v31", path: pathname });
  }
  if (userVersion < 35) {
    migrations.push({ kind: "local-workspace-cas-v35", path: pathname });
  }
  if (userVersion < 36) {
    migrations.push({ kind: "template-names-v36", path: pathname });
  }
  if (userVersion < 37) {
    migrations.push({ kind: "worker-resource-receipts-v37", path: pathname });
  }
  if (userVersion < 38) {
    migrations.push({ kind: "repository-disk-authority-v38", path: pathname });
  }
  if (!hasCanonicalAuditEventsSchema(db)) {
    migrations.push({ kind: "audit-events-v2", path: pathname });
  }
  if (tableExists(db, "audit_events") && userVersion < OPENCLAW_STATE_STRICT_SCHEMA_VERSION) {
    migrations.push({ kind: "strict-tables-v3", path: pathname });
  }
  if (sessionWatchMigration.needsSessionWatchCursorProvenanceMigration(db, userVersion)) {
    migrations.push({ kind: "session-watch-cursor-provenance-v4", path: pathname });
  }
  migrations.push(...operatorApprovalMigration.detectOperatorApprovalSchemaMigration(db, pathname));
  return migrations;
}
