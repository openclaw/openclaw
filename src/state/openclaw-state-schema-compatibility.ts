import {
  getCanonicalSqliteNamedIndexNames,
  type SqliteSchemaCompatibility,
  type SqliteSchemaIssue,
  type SqliteTableContractReader,
} from "../infra/sqlite-schema-contract.js";
import { WITHDRAWN_STATE_SCHEMA_VERSION } from "./openclaw-schema-versions.js";
import {
  ORDERED_STARTUP_ADDITIVE_STATE_COLUMNS,
  CLAW_FIRST_USE_ADDITIVE_STATE_COLUMN_DEFINITIONS,
  CLAW_LAZY_ADDITIVE_STATE_COLUMN_DEFINITIONS,
  CLAW_STARTUP_ADDITIVE_STATE_COLUMN_DEFINITIONS,
} from "./openclaw-state-db-additive-columns.js";
import {
  DOCTOR_OWNED_STATE_TABLES,
  LAZY_ADDITIVE_STATE_INDEXES,
  LAZY_ADDITIVE_STATE_TABLES,
} from "./openclaw-state-db-contract.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";

export const STATE_V6_ADDITIVE_TABLES = [
  ...LAZY_ADDITIVE_STATE_TABLES,
  "worker_session_tool_operations",
  "worker_turn_tool_authorities",
] as const;
export const STATE_V5_ADDITIVE_TABLES = [
  "agent_database_leases",
  "agent_deletion_journal",
  "claw_cron_refs",
  "claw_installs",
  "claw_mcp_server_refs",
  "claw_package_refs",
  "claw_workspace_files",
  "config_machine_state",
  "cron_job_scratch",
  "meeting_transcript_sessions",
  "meeting_transcript_summaries",
  "meeting_transcript_utterances",
  "outbound_media_provenance",
  "worker_environment_credentials",
  "worker_transcript_commit_heads",
  "worker_transcript_commits",
  ...STATE_V6_ADDITIVE_TABLES,
] as const;
const CLAW_LAZY_ADDITIVE_STATE_COLUMNS = CLAW_LAZY_ADDITIVE_STATE_COLUMN_DEFINITIONS.map(
  ({ columnName, tableName }) => `${tableName}.${columnName}`,
);

const CLAW_FIRST_USE_ADDITIVE_STATE_COLUMNS = CLAW_FIRST_USE_ADDITIVE_STATE_COLUMN_DEFINITIONS.map(
  ({ columnName, tableName }) => `${tableName}.${columnName}`,
);
const CLAW_FIRST_USE_ADDITIVE_STATE_COLUMN_SET = new Set<string>(
  CLAW_FIRST_USE_ADDITIVE_STATE_COLUMNS,
);
const CLAW_STARTUP_ADDITIVE_STATE_COLUMN_SET = new Set<string>([
  ...CLAW_STARTUP_ADDITIVE_STATE_COLUMN_DEFINITIONS.map(
    ({ columnName, tableName }) => `${tableName}.${columnName}`,
  ),
  ...Object.values(ORDERED_STARTUP_ADDITIVE_STATE_COLUMNS)
    .flat()
    .map(([tableName, definition]) => `${tableName}.${definition.split(" ", 1)[0]}`),
]);
const CLAW_STARTUP_ADDITIVE_STATE_TABLES = [
  "worker_session_tool_operations",
  "worker_turn_tool_authorities",
] as const;
const CLAW_STARTUP_ADDITIVE_STATE_TABLE_SET = new Set<string>(CLAW_STARTUP_ADDITIVE_STATE_TABLES);
const CLAW_READONLY_OPTIONAL_STATE_INDEXES = [
  "idx_meeting_transcript_utterances_id",
  "idx_operator_approvals_source_run_resolved",
  "idx_worker_session_placements_environment",
  "idx_subagent_runs_maintenance_protected",
] as const;
let openClawStateCanonicalNamedIndexSet: ReadonlySet<string> | undefined;

function getOpenClawStateCanonicalNamedIndexSet(): ReadonlySet<string> {
  openClawStateCanonicalNamedIndexSet ??= new Set(
    getCanonicalSqliteNamedIndexNames(OPENCLAW_STATE_SCHEMA_SQL),
  );
  return openClawStateCanonicalNamedIndexSet;
}

export { getOpenClawStateRuntimeSchema } from "./openclaw-state-schema-runtime.js";

export const RETAINED_STATE_TABLES = ["fleet_cells"] as const;

const STATE_PERSISTENT_SCHEMA_COMPATIBILITY: SqliteSchemaCompatibility = {
  excludedTables: RETAINED_STATE_TABLES,
  allowCompatibleAdditiveColumns: true,
  allowedMissingTables: DOCTOR_OWNED_STATE_TABLES,
  allowedMissingColumns: CLAW_FIRST_USE_ADDITIVE_STATE_COLUMNS,
  allowedMissingIndexes: ["idx_subagent_runs_maintenance_protected"],
  allowedColumnDefinitions: {
    "diagnostic_events.sequence": ["sequence INTEGER NOT NULL DEFAULT 0"],
    "template_package_refs.package_integrity": [
      "package_integrity TEXT NOT NULL DEFAULT 'sha256:0000000000000000000000000000000000000000000000000000000000000000'",
    ],
    "template_package_refs.updated_at_ms": ["updated_at_ms INTEGER NOT NULL DEFAULT 0"],
    "cron_jobs.enabled": ["enabled INTEGER NOT NULL DEFAULT 1"],
    "cron_jobs.name": ["name TEXT NOT NULL DEFAULT ''"],
    "cron_jobs.payload_kind": ["payload_kind TEXT NOT NULL DEFAULT 'message'"],
    "current_conversation_bindings.conversation_kind": [
      "conversation_kind TEXT NOT NULL DEFAULT 'channel'",
    ],
    "operator_approvals.resolution_ref": ["resolution_ref TEXT"],
    "worker_environments.desktop_json": ["desktop_json TEXT"],
    "worker_environments.bootstrap_install_kind": ["bootstrap_install_kind TEXT"],
    "worker_environments.shared_host": ["shared_host INTEGER CHECK (shared_host IN (0, 1))"],
    "worker_environments.node_setup_id": ["node_setup_id TEXT"],
    "worker_environments.node_device_id": ["node_device_id TEXT"],
    "worker_session_placements.terminal_reason": ["terminal_reason TEXT"],
    "worker_session_placements.terminal_at_ms": ["terminal_at_ms INTEGER"],
  },
};

export const STATE_RUNTIME_SCHEMA_COMPATIBILITY: SqliteSchemaCompatibility = {
  ...STATE_PERSISTENT_SCHEMA_COMPATIBILITY,
  excludedTables: [...RETAINED_STATE_TABLES, ...LAZY_ADDITIVE_STATE_TABLES],
  excludedIndexes: LAZY_ADDITIVE_STATE_INDEXES,
};

export function findMissingLazyStateStartupColumn(readTable: SqliteTableContractReader) {
  for (const { tableName, columnName } of CLAW_STARTUP_ADDITIVE_STATE_COLUMN_DEFINITIONS) {
    if (!STATE_RUNTIME_SCHEMA_COMPATIBILITY.excludedTables?.includes(tableName)) {
      continue;
    }
    const table = readTable(tableName);
    if (table && !table.columns.some((column) => column.name === columnName)) {
      return { tableName, columnName };
    }
  }
  return undefined;
}

export const OPENCLAW_STATE_MAINTENANCE_SCHEMA_COMPATIBILITY: SqliteSchemaCompatibility = {
  ...STATE_PERSISTENT_SCHEMA_COMPATIBILITY,
  allowedMissingTables: [
    ...LAZY_ADDITIVE_STATE_TABLES,
    ...CLAW_STARTUP_ADDITIVE_STATE_TABLES,
    ...DOCTOR_OWNED_STATE_TABLES,
  ],
  allowedMissingIndexes: CLAW_READONLY_OPTIONAL_STATE_INDEXES,
  allowedMissingColumns: CLAW_LAZY_ADDITIVE_STATE_COLUMNS,
};

export function isOpenClawStateStartupRepairableSchemaIssue(issue: SqliteSchemaIssue): boolean {
  if (issue.code === "missing-table") {
    return CLAW_STARTUP_ADDITIVE_STATE_TABLE_SET.has(issue.objectName);
  }
  if (issue.code === "missing-column") {
    return CLAW_STARTUP_ADDITIVE_STATE_COLUMN_SET.has(issue.objectName);
  }
  return (
    issue.code === "missing-or-drifted-index" &&
    getOpenClawStateCanonicalNamedIndexSet().has(issue.objectName)
  );
}

export function isOpenClawStateFirstUseSchemaIssue(issue: SqliteSchemaIssue): boolean {
  return (
    issue.code === "missing-column" &&
    CLAW_FIRST_USE_ADDITIVE_STATE_COLUMN_SET.has(issue.objectName)
  );
}

export function allowWithdrawnStateIndex(
  contentVersion: number,
  compatibility: SqliteSchemaCompatibility,
): SqliteSchemaCompatibility {
  return contentVersion === WITHDRAWN_STATE_SCHEMA_VERSION
    ? {
        ...compatibility,
        allowedMissingIndexes: [
          ...(compatibility.allowedMissingIndexes ?? []),
          "idx_meeting_transcript_sessions_id",
        ],
      }
    : compatibility;
}
