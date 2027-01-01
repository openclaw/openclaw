export const SCHEMA_READER_FLOOR_SQL_FILES = {
  agent: "src/state/openclaw-agent-schema.sql",
  state: "src/state/openclaw-state-schema.sql",
};

export const SCHEMA_READER_FLOOR_VERSION_FILE = "src/state/openclaw-schema-versions.ts";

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
  "src/infra/state-migrations.agent-database-plan.ts",
  "src/state/state-upgrade-databases.ts",
  "src/state/openclaw-agent-db-metadata.ts",
  "src/state/openclaw-agent-db-engine.ts",
  "src/state/openclaw-state-db-engine.ts",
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
  "src/infra/database-engine/postgres-schema-fragment.ts",
  "src/state/openclaw-agent-transcript-v2-schema.ts",
];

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

export const SCHEMA_READER_FLOOR_ENGINE_FILES = {
  agent: "src/state/openclaw-agent-db-engine.ts",
  state: "src/state/openclaw-state-db-engine.ts",
};

export const SCHEMA_READER_FLOOR_STEP_FILES = {
  agent: [
    "src/state/openclaw-schema-versions.ts",
    "src/state/openclaw-agent-postgres-migrations.ts",
  ],
  state: [],
};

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

export const SCHEMA_READER_FLOOR_WATCHED_GLOBS = [
  ...SCHEMA_READER_FLOOR_PATHS,
  "src/state/openclaw-agent-member-access-schema.ts",
  "src/state/postgres-schema.generated/**",
  "src/infra/sqlite-schema-catalog*.ts",
  "src/infra/sqlite-schema-contract*.ts",
];

export const SCHEMA_READER_FLOOR_CI_GLOBS = [
  ".github/workflows/ci.yml",
  ".github/actions/**",
  "scripts/ci-build-manifest.mjs",
  "scripts/tsx.mjs",
];
