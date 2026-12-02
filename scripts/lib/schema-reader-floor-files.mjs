// Every file the schema-reader-floor check reads. CI selects the check when one of them changes.

export const SCHEMA_READER_FLOOR_SQL_FILES = {
  agent: "src/state/openclaw-agent-schema.sql",
  state: "src/state/openclaw-state-schema.sql",
};

export const SCHEMA_READER_FLOOR_VERSION_FILE = "src/state/openclaw-schema-versions.ts";

/** Classifier, floor publishers and check sources: any edit counts as a possible floor raise. */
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
  "src/state/openclaw-agent-db-metadata-write.ts",
  "src/state/openclaw-agent-db-schema-helpers.ts",
  "src/state/openclaw-agent-db-schema.ts",
  "src/state/openclaw-state-schema-publication.ts",
  "src/infra/database-engine/postgres-catalog.ts",
  "scripts/check-schema-reader-floor.mts",
  "scripts/generate-postgres-schema.mts",
  "scripts/lib/postgres-runtime-source.mts",
  "scripts/lib/postgres-schema-catalog.mts",
  "scripts/lib/postgres-schema-triggers.mts",
  "scripts/lib/schema-reader-floor.mts",
  "scripts/lib/schema-reader-floor-files.mjs",
  "scripts/lib/sqlite-schema-catalog.mts",
];

/** Existing generated migration programs need the same handling as classifier source. */
export function isSchemaReaderFloorGuardFile(file) {
  return (
    SCHEMA_READER_FLOOR_GUARD_FILES.includes(file) ||
    /^src\/state\/postgres-schema\.generated\/(?:agent|state)-v\d+-v\d+\.postgres\.sql$/.test(file)
  );
}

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
  agent: ["src/state/openclaw-agent-member-access-schema.ts"],
  state: [],
};

export const SCHEMA_READER_FLOOR_PATHS = [
  ...Object.values(SCHEMA_READER_FLOOR_SQL_FILES),
  SCHEMA_READER_FLOOR_VERSION_FILE,
  ...SCHEMA_READER_FLOOR_GUARD_FILES,
  ...Object.values(SCHEMA_READER_FLOOR_ALLOWLIST_FILES).flat(),
  ...Object.values(SCHEMA_READER_FLOOR_ENGINE_FILES),
  ...Object.values(SCHEMA_READER_FLOOR_STEP_FILES).flat(),
];
