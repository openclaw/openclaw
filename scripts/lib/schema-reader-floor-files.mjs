// Every file the schema-reader-floor check reads. CI selects the check when one of them changes.

export const SCHEMA_READER_FLOOR_SQL_FILES = {
  agent: "src/state/openclaw-agent-schema.sql",
  state: "src/state/openclaw-state-schema.sql",
};

export const SCHEMA_READER_FLOOR_VERSION_FILE = "src/state/openclaw-schema-versions.ts";

/**
 * Classifier, floor publishers and check sources: unverified edits count as a possible raise.
 * Files an additive schema bump must edit are content-checked instead (`CONTENT_FILES`, the step
 * file and the engines' step list).
 */
export const SCHEMA_READER_FLOOR_GUARD_FILES = [
  "src/infra/sqlite-additive-column.ts",
  "src/infra/sqlite-schema-catalog.ts",
  "src/infra/sqlite-schema-catalog-types.ts",
  "src/infra/sqlite-schema-contract.ts",
  "src/infra/sqlite-schema-contract-assembly.ts",
  "src/infra/sqlite-schema-fingerprint.ts",
  "src/infra/sqlite-schema-issues.ts",
  "src/infra/sqlite-schema-sql.ts",
  "src/infra/database-engine/schema-floor.ts",
  "src/infra/database-engine/adapters.ts",
  "src/infra/database-engine/port.worker.ts",
  "src/infra/database-engine/port-descriptor.ts",
  "src/infra/database-engine/agent-port-floor.ts",
  "src/infra/database-engine/state-port-floor.ts",
  "src/infra/state-migrations.agent-database-plan.ts",
  "src/state/state-upgrade-databases.ts",
  "src/state/openclaw-agent-db-metadata.ts",
  "src/state/openclaw-agent-db-engine.ts",
  "src/state/openclaw-state-db-engine.ts",
  "src/state/openclaw-state-db-doctor-repair-plan.ts",
  "src/state/openclaw-state-db-existing-write.ts",
  "src/state/openclaw-state-db-schema-repair.ts",
  "src/state/openclaw-agent-db-metadata-write.ts",
  "src/state/openclaw-agent-db-schema-helpers.ts",
  "src/state/openclaw-agent-db-schema.ts",
  "src/state/openclaw-state-schema-publication.ts",
  "scripts/check-schema-reader-floor.mts",
  "scripts/lib/schema-reader-floor.mts",
  "scripts/lib/schema-reader-floor-files.mjs",
  "scripts/lib/sqlite-schema-catalog.mts",
  "scripts/lib/typecheck-inert.mts",
  "scripts/lib/native-typescript.mts",
  "scripts/lib/ts-guard-utils.mts",
];

/** Modules whose exported compatibility objects decide what the classifier tolerates. */
export const SCHEMA_READER_FLOOR_ALLOWLIST_FILES = {
  agent: [
    "src/state/openclaw-agent-db-schema-compatibility.ts",
    "src/state/openclaw-agent-db-additive-columns.ts",
  ],
  state: [
    "src/state/openclaw-state-schema-compatibility.ts",
    "src/state/openclaw-state-db-additive-columns.ts",
    "src/state/openclaw-state-db-contract.ts",
  ],
};

/** Engine modules whose exported store schema lists the PostgreSQL steps and their floors. */
export const SCHEMA_READER_FLOOR_ENGINE_FILES = {
  agent: "src/state/openclaw-agent-db-engine.ts",
  state: "src/state/openclaw-state-db-engine.ts",
};

/** Modules the engines' step floors come from. */
export const SCHEMA_READER_FLOOR_STEP_FILES = {
  agent: [
    "src/state/openclaw-schema-versions.ts",
    "src/state/openclaw-agent-postgres-migrations.ts",
  ],
  state: [],
};

/**
 * Agent files every additive bump edits, checked by content: the migration-schema history must
 * keep every earlier version byte for byte, the port descriptor must use the guarded floor
 * functions in `agent-port-floor.ts`, and the SQLite version steps run through the head
 * simulation, which checks the floor every seed publishes.
 */
const SCHEMA_READER_FLOOR_CONTENT_FILES = [
  "src/state/openclaw-agent-schema-history.ts",
  "src/infra/database-engine/agent-port-descriptor.ts",
  "src/state/openclaw-agent-db-session-migrations.ts",
];

export const SCHEMA_READER_FLOOR_PATHS = [
  ...Object.values(SCHEMA_READER_FLOOR_SQL_FILES),
  SCHEMA_READER_FLOOR_VERSION_FILE,
  ...SCHEMA_READER_FLOOR_GUARD_FILES,
  ...Object.values(SCHEMA_READER_FLOOR_ALLOWLIST_FILES).flat(),
  ...Object.values(SCHEMA_READER_FLOOR_ENGINE_FILES),
  ...Object.values(SCHEMA_READER_FLOOR_STEP_FILES).flat(),
  ...SCHEMA_READER_FLOOR_CONTENT_FILES,
];
