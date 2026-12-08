import type { DatabaseSync } from "node:sqlite";
import { MEMORY_PATH_POSTGRES_INDEX_SQL } from "../../packages/memory-host-sdk/src/host/memory-path-postgres.js";
import { admitStoreSearch } from "../infra/database-engine/adapters.js";
import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import type { SearchSchema, StoreSchema } from "../infra/database-engine/contract.js";
import { openEngineStore } from "../infra/database-engine/open.js";
import { getPostgresPhysicalFacts } from "../infra/database-engine/physical-facts.js";
import {
  postgresIndexOrderingMigration,
  withLegacyPostgresIndexOrdering,
} from "../infra/database-engine/postgres-index-ordering.js";
import {
  admitStoreSearchExtension,
  arePostgresSearchExtensionsAdmitted,
} from "../infra/database-engine/search-extension.js";
import {
  isPostgresSqlConnection,
  type EngineConnection,
  type PostgresSqlConnection,
} from "../infra/sql-connection.js";
import { captureSqliteSchemaFacts } from "../infra/sqlite-schema-admission.js";
import { admitSqliteSchema, getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { VERSION } from "../version.js";
import {
  AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION,
  agentActiveEventFactsPostgresMigration,
  withoutAgentPostgresActiveEventFacts,
} from "./openclaw-agent-active-event-facts-schema.js";
import {
  agentColdArchiveChunksPostgresMigration,
  withoutAgentPostgresColdArchiveChunks,
} from "./openclaw-agent-cold-archive-chunks-schema.js";
import {
  agentColdNavigationPostgresMigration,
  withoutAgentPostgresColdNavigation,
} from "./openclaw-agent-cold-navigation-schema.js";
import {
  AGENT_CREATION_OPERATIONS_SCHEMA_VERSION,
  withoutAgentPostgresCreationOperations,
  agentCreationOperationsPostgresMigration,
} from "./openclaw-agent-creation-operations-schema.js";
import {
  AGENT_COLD_ARCHIVE_CHUNKS_SCHEMA_VERSION,
  AGENT_COLD_NAVIGATION_SCHEMA_VERSION,
  AGENT_INDEX_RETIREMENT_SCHEMA_VERSION,
  AGENT_MEMORY_REVISION_SCHEMA_VERSION,
  AGENT_VECTOR_DECODER_SCHEMA_VERSION,
  AGENT_TEXT_SEARCH_SCHEMA_VERSION,
  AGENT_VECTOR_SEARCH_SCHEMA_VERSION,
  AGENT_WRITE_LAYOUT_SCHEMA_VERSION,
  AGENT_TRAJECTORY_STORAGE_SCHEMA_VERSION,
  OPENCLAW_AGENT_SCHEMA_VERSION,
} from "./openclaw-agent-db-contract.js";
import { assertAgentDatabaseMaintenanceAuthority } from "./openclaw-agent-db-maintenance-authority.js";
import {
  publishAgentSchemaMetadata,
  readExistingAgentSchemaMeta,
} from "./openclaw-agent-db-metadata.js";
import { assertCurrentAgentSchemaMetadata } from "./openclaw-agent-db-schema-read.js";
import {
  AGENT_INDEX_RETIREMENT_SQL,
  withLegacyAgentPostgresIndexes,
} from "./openclaw-agent-index-retirement-migration.js";
import {
  AGENT_MEMBER_ACCESS_SCHEMA_VERSION,
  AGENT_MEMBER_ACCESS_POSTGRES_MIGRATION_SQL,
  getAgentMemberAccessMinReader,
  withoutAgentPostgresMemberAccess,
} from "./openclaw-agent-member-access-schema.js";
import { withLegacyAgentPostgresMemoryPaths } from "./openclaw-agent-memory-path-migration.js";
import {
  AGENT_MEMORY_REVISION_POSTGRES_SQL,
  withLegacyAgentPostgresMemoryRevisionTriggers,
} from "./openclaw-agent-memory-revision-migration.js";
import {
  AGENT_PENDING_INPUT_ENDINGS_SCHEMA_VERSION,
  AGENT_PENDING_INPUT_ENDINGS_POSTGRES_MIGRATION_SQL,
  withoutAgentPostgresPendingInputEndings,
} from "./openclaw-agent-pending-input-endings-schema.js";
import {
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  sessionRecipientAuthorityPostgresSql,
  withoutSessionRecipientAuthorityPostgresSchema,
} from "./openclaw-agent-recipient-authority-schema.js";
import { agentTranscriptSearchSchema } from "./openclaw-agent-search-schema.js";
import { AGENT_TEXT_SEARCH_POSTGRES_SQL } from "./openclaw-agent-text-search-migration.js";
import {
  AGENT_TOOL_USAGE_SCHEMA_VERSION,
  agentToolUsagePostgresMigration,
  withoutAgentPostgresToolUsage,
} from "./openclaw-agent-tool-usage-schema.js";
import {
  AGENT_TRAJECTORY_STORAGE_POSTGRES_MIGRATION_SQL,
  withLegacyAgentPostgresTrajectoryStorage,
} from "./openclaw-agent-trajectory-storage-migration.js";
import { AGENT_VECTOR_DECODER_POSTGRES_SQL } from "./openclaw-agent-vector-decoder-migration.js";
import { AGENT_VECTOR_SEARCH_POSTGRES_SQL } from "./openclaw-agent-vector-search-migration.js";
import {
  AGENT_WRITE_LAYOUT_POSTGRES_MIGRATION_SQL,
  withLegacyAgentPostgresWriteLayout,
} from "./openclaw-agent-write-layout-migration.js";
import { AGENT_ARCHIVE_UNDO_SCHEMA_VERSION } from "./openclaw-schema-versions.js";
import { agentPostgresRuntime } from "./postgres-schema.generated/agent-runtime.js";
import { agentSearchPostgresRuntime } from "./postgres-schema.generated/agent-search-runtime.js";

export function agentEngineInput() {
  return getDatabaseEngineInput("agent");
}

/** Enabled features prepare their definitions; the agent opener retains DDL custody. */
export function admitAgentEngineSearchExtensions(
  db: EngineConnection,
  definitions: Readonly<Record<string, SearchSchema>>,
  admit: (stage: "transaction" | "commit") => void,
  rebuild = false,
): void {
  if (!isPostgresSqlConnection(db)) {
    return;
  }
  if (arePostgresSearchExtensionsAdmitted(db, definitions)) {
    for (const definition of Object.values(definitions)) {
      admitStoreSearch(db, definition);
    }
    return;
  }
  db.runTransaction(
    () => {
      admit("transaction");
      for (const [name, definition] of Object.entries(definitions)) {
        admitStoreSearchExtension(db, name, definition, rebuild);
      }
    },
    {
      withCommit: (commit) => {
        admit("commit");
        commit();
      },
    },
  );
}

export function withoutAgentPostgresArchiveUndo(schema: string): string {
  return schema.replace('  "archive_undo_marker" text COLLATE "C",\n', "");
}

function createAgentPostgresMigrations(): StoreSchema["postgresMigrations"] {
  const agentPostgresSql = agentEngineSchema.postgres;
  // Continuation's recipient authority (v46) sits above upstream's v45, its archive undo marker.
  const agentPostgresV45Sql = withoutSessionRecipientAuthorityPostgresSchema(agentPostgresSql);
  const agentPostgresV44Sql = withoutAgentPostgresArchiveUndo(agentPostgresV45Sql);
  const agentPostgresV43Sql = withoutAgentPostgresMemberAccess(agentPostgresV44Sql);
  const agentPostgresV42Sql = withoutAgentPostgresPendingInputEndings(agentPostgresV43Sql);
  const agentPostgresV41Sql = withoutAgentPostgresToolUsage(agentPostgresV42Sql);
  const agentPostgresV40Sql = withoutAgentPostgresActiveEventFacts(agentPostgresV41Sql);
  const agentPostgresV39Sql = withoutAgentPostgresCreationOperations(agentPostgresV40Sql);
  const agentPostgresV38Sql = withoutAgentPostgresColdNavigation(agentPostgresV39Sql);
  const agentPostgresV36Sql = withoutAgentPostgresColdArchiveChunks(agentPostgresV38Sql);
  const agentPostgresV35Sql = withLegacyAgentPostgresMemoryPaths(agentPostgresV36Sql);
  const agentPostgresV34Sql = withLegacyPostgresIndexOrdering(
    agentPostgresV35Sql,
    "schema-nullability",
  );
  const agentPostgresV33Sql = withLegacyPostgresIndexOrdering(agentPostgresV34Sql);
  const agentPostgresV30Sql = withLegacyAgentPostgresMemoryRevisionTriggers(agentPostgresV33Sql);
  const agentPostgresV29Sql = withLegacyAgentPostgresTrajectoryStorage(agentPostgresV30Sql);
  const agentPostgresV28Sql = withLegacyAgentPostgresIndexes(agentPostgresV29Sql);
  return [
    {
      version: AGENT_WRITE_LAYOUT_SCHEMA_VERSION,
      fromSchema: { postgres: withLegacyAgentPostgresWriteLayout(agentPostgresV28Sql) },
      schema: { postgres: agentPostgresV28Sql },
      sql: `${AGENT_WRITE_LAYOUT_POSTGRES_MIGRATION_SQL}
        UPDATE schema_meta
        SET schema_version = ${AGENT_WRITE_LAYOUT_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_INDEX_RETIREMENT_SCHEMA_VERSION,
      fromSchema: { postgres: agentPostgresV28Sql },
      schema: { postgres: agentPostgresV29Sql },
      sql: `${AGENT_INDEX_RETIREMENT_SQL}
        ALTER FUNCTION openclaw_transcript_navigation_check(text)
          STRICT SET search_path = pg_catalog;
        UPDATE schema_meta
        SET schema_version = ${AGENT_INDEX_RETIREMENT_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_TRAJECTORY_STORAGE_SCHEMA_VERSION,
      fromSchema: { postgres: agentPostgresV29Sql },
      schema: { postgres: agentPostgresV30Sql },
      sql: `${AGENT_TRAJECTORY_STORAGE_POSTGRES_MIGRATION_SQL}
        UPDATE schema_meta
        SET schema_version = ${AGENT_TRAJECTORY_STORAGE_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_MEMORY_REVISION_SCHEMA_VERSION,
      fromSchema: { postgres: agentPostgresV30Sql },
      schema: { postgres: agentPostgresV33Sql },
      sql: `${AGENT_MEMORY_REVISION_POSTGRES_SQL}
        UPDATE schema_meta
        SET schema_version = ${AGENT_MEMORY_REVISION_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_VECTOR_DECODER_SCHEMA_VERSION,
      fromSchema: { postgres: agentPostgresV33Sql },
      schema: { postgres: agentPostgresV33Sql, postgresVectorDecoderVersion: 2 },
      sql: `${AGENT_VECTOR_DECODER_POSTGRES_SQL}
        UPDATE schema_meta
        SET schema_version = ${AGENT_VECTOR_DECODER_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_VECTOR_SEARCH_SCHEMA_VERSION,
      fromSchema: { postgres: agentPostgresV33Sql, postgresVectorDecoderVersion: 2 },
      schema: {
        postgres: agentPostgresV33Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
      },
      sql: `${AGENT_VECTOR_SEARCH_POSTGRES_SQL}
        UPDATE schema_meta
        SET schema_version = ${AGENT_VECTOR_SEARCH_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: 34,
      fromSchema: {
        postgres: agentPostgresV33Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
      },
      schema: {
        postgres: agentPostgresV34Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
      },
      sql: `${postgresIndexOrderingMigration(agentPostgresV34Sql)}
        UPDATE schema_meta
        SET schema_version = 34,
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: 35,
      fromSchema: {
        postgres: agentPostgresV34Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
      },
      schema: {
        postgres: agentPostgresV35Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
      },
      sql: `${postgresIndexOrderingMigration(agentPostgresV35Sql, "schema-nullability")}
        UPDATE schema_meta
        SET schema_version = 35,
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: 36,
      fromSchema: {
        postgres: agentPostgresV35Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
      },
      schema: {
        postgres: agentPostgresV36Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
      },
      sql: `${MEMORY_PATH_POSTGRES_INDEX_SQL}
        UPDATE schema_meta
        SET schema_version = 36,
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_COLD_ARCHIVE_CHUNKS_SCHEMA_VERSION,
      fromSchema: {
        postgres: agentPostgresV36Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
      },
      schema: {
        postgres: agentPostgresV38Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
      },
      sql: `${agentColdArchiveChunksPostgresMigration(agentPostgresV38Sql)}
        UPDATE schema_meta
        SET schema_version = ${AGENT_COLD_ARCHIVE_CHUNKS_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_TEXT_SEARCH_SCHEMA_VERSION,
      fromSchema: {
        postgres: agentPostgresV38Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
      },
      schema: {
        postgres: agentPostgresV38Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      sql: `${AGENT_TEXT_SEARCH_POSTGRES_SQL}
        UPDATE schema_meta
        SET schema_version = ${AGENT_TEXT_SEARCH_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_COLD_NAVIGATION_SCHEMA_VERSION,
      fromSchema: {
        postgres: agentPostgresV38Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      schema: {
        postgres: agentPostgresV39Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      sql: `${agentColdNavigationPostgresMigration(agentPostgresV39Sql)}
        UPDATE schema_meta
        SET schema_version = ${AGENT_COLD_NAVIGATION_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_CREATION_OPERATIONS_SCHEMA_VERSION,
      fromSchema: {
        postgres: agentPostgresV39Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      schema: {
        postgres: agentPostgresV40Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      sql: `${agentCreationOperationsPostgresMigration(agentPostgresV40Sql)}
        UPDATE schema_meta
        SET schema_version = ${AGENT_CREATION_OPERATIONS_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION,
      fromSchema: {
        postgres: agentPostgresV40Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      schema: {
        postgres: agentPostgresV41Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      sql: `${agentActiveEventFactsPostgresMigration(agentPostgresV41Sql)}
        UPDATE schema_meta
        SET schema_version = ${AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_TOOL_USAGE_SCHEMA_VERSION,
      fromSchema: {
        postgres: agentPostgresV41Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      schema: {
        postgres: agentPostgresV42Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      sql: `${agentToolUsagePostgresMigration(agentPostgresV42Sql)}
        UPDATE schema_meta
        SET schema_version = ${AGENT_TOOL_USAGE_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_PENDING_INPUT_ENDINGS_SCHEMA_VERSION,
      fromSchema: {
        postgres: agentPostgresV42Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      schema: {
        postgres: agentPostgresV43Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      sql: `${AGENT_PENDING_INPUT_ENDINGS_POSTGRES_MIGRATION_SQL}
        UPDATE schema_meta
        SET schema_version = ${AGENT_PENDING_INPUT_ENDINGS_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_MEMBER_ACCESS_SCHEMA_VERSION,
      get minReader() {
        return getAgentMemberAccessMinReader();
      },
      fromSchema: {
        postgres: agentPostgresV43Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      schema: {
        postgres: agentPostgresV44Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      sql: `${AGENT_MEMBER_ACCESS_POSTGRES_MIGRATION_SQL}
        UPDATE schema_meta SET schema_version = ${AGENT_MEMBER_ACCESS_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_ARCHIVE_UNDO_SCHEMA_VERSION,
      // PostgreSQL never issues the marker; the nullable column keeps the v44 reader floor.
      get minReader() {
        return getAgentMemberAccessMinReader();
      },
      fromSchema: {
        postgres: agentPostgresV44Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      schema: {
        postgres: agentPostgresV45Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      sql: `ALTER TABLE session_nodes ADD COLUMN archive_undo_marker TEXT COLLATE "C";
        UPDATE schema_meta SET schema_version = ${AGENT_ARCHIVE_UNDO_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
      minReader: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
      fromSchema: {
        postgres: agentPostgresV45Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      schema: {
        postgres: agentPostgresSql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      sql: `${sessionRecipientAuthorityPostgresSql(agentPostgresSql)}
        UPDATE schema_meta
        SET schema_version = ${AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
  ];
}

export const agentEngineSchema: StoreSchema & { postgres: string } = {
  id: "agent",
  version: OPENCLAW_AGENT_SCHEMA_VERSION,
  sqlite: "",
  get postgres() {
    // SQLite readers import this owner but never consume its PostgreSQL DDL or catalog.
    const value = `${agentPostgresRuntime.sql}\n${agentSearchPostgresRuntime.sql}`;
    Object.defineProperty(this, "postgres", {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return value;
  },
  postgresVectorDecoderVersion: 2,
  postgresVectorSearchVersion: 2,
  postgresTextSearchVersion: 2,
  search: agentTranscriptSearchSchema,
  get postgresMigrations() {
    // SQLite workers never need historical PostgreSQL schemas. Materialize once on first use.
    const value = createAgentPostgresMigrations();
    Object.defineProperty(this, "postgresMigrations", {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return value;
  },
};

function admitAgentPostgres(
  db: PostgresSqlConnection,
  agentId: string | undefined,
  pathname: string,
  fresh: boolean,
) {
  if (fresh) {
    if (agentId === undefined) {
      throw new Error("Creating an agent database requires an agent owner");
    }
    const now = Date.now();
    // sqlite-allow-raw: PostgreSQL schema bootstrap seeds the canonical singleton row.
    db.exec("INSERT INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0)");
    // sqlite-allow-raw: PostgreSQL schema bootstrap seeds the canonical singleton row.
    db.exec("INSERT INTO memory_index_state (id, revision) VALUES (1, 0)");
    // sqlite-allow-raw: PostgreSQL schema bootstrap records its initial owner and version.
    db.prepare(`INSERT INTO schema_meta
      (meta_key, role, schema_version, agent_id, app_version, created_at, updated_at)
      VALUES ('primary', 'agent', ?, ?, ?, ?, ?)`).run(
      OPENCLAW_AGENT_SCHEMA_VERSION,
      agentId,
      VERSION,
      now,
      now,
    );
    publishAgentSchemaMetadata(db, {
      agentId,
      role: "agent",
      schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      minReader: OPENCLAW_AGENT_SCHEMA_VERSION,
    });
  }
  const metadata = readExistingAgentSchemaMeta(db);
  assertCurrentAgentSchemaMetadata(
    metadata,
    agentId ?? metadata?.agentId ?? "",
    pathname,
    agentEngineSchema.version,
  );
  const facts = getPostgresPhysicalFacts(db);
  if (
    !facts ||
    facts.version < agentEngineSchema.version ||
    facts.minReader > agentEngineSchema.version ||
    metadata?.schemaVersion !== facts.version
  ) {
    throw new Error("Agent database has no current PostgreSQL schema admission");
  }
  // Nested worker writes must see the identity anchor's completed native admission.
  admitSqliteSchema(db.anchor);
}

/** The existing agent owner retains the anchor and all execution/close custody. */
export function openAgentEngineStore(
  anchor: DatabaseSync,
  agentId: string | undefined,
  pathname: string,
  existingOnly = false,
  closeOnFailure?: (db: PostgresSqlConnection, error: unknown) => never,
  /** Short read-only leases may retain an idle PostgreSQL transport in this worker. */
  reusePostgresConnection = false,
) {
  if (agentId === undefined && !existingOnly) {
    throw new Error("Creating an agent database requires an agent owner");
  }
  const input = agentEngineInput();
  const inspectSqlite = () => {
    const facts = getAdmittedSqliteSchemaFacts(anchor) ?? captureSqliteSchemaFacts(anchor);
    return {
      hasEngineAnchor: facts.tables.has("openclaw_engine_anchor"),
      hasExistingData: [...facts.tables, ...facts.views, ...facts.triggers.keys()].some(
        (name) => name !== "openclaw_engine_anchor" && !name.startsWith("sqlite_"),
      ),
    };
  };
  const retainedPostgres = Boolean(input && inspectSqlite().hasEngineAnchor);
  const open = () =>
    openEngineStore({
      anchor,
      schema: agentEngineSchema,
      input,
      existingOnly: existingOnly || retainedPostgres,
      reusePostgresConnection,
      closeOnFailure,
      assertMigrationCurrent: assertAgentDatabaseMaintenanceAuthority,
      prepareAnchor: () => {},
      openSqlite: () => {},
      inspectSqlite,
      admitPostgres: (db, fresh) => admitAgentPostgres(db, agentId, pathname, fresh),
    });
  // Publish the anchor only after PostgreSQL commits its schema and agent identity.
  // A crash between commits can leave an unused initialized namespace, never an incomplete anchor.
  return input && !existingOnly && !retainedPostgres
    ? runSqliteImmediateTransactionSync(anchor, open)
    : open();
}
