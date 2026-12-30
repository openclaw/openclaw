import { MEMORY_PATH_POSTGRES_INDEX_SQL } from "../../packages/memory-host-sdk/src/host/memory-path-postgres.js";
import type { StoreSchema } from "../infra/database-engine/contract.js";
import {
  postgresIndexOrderingMigration,
  withLegacyPostgresIndexOrdering,
} from "../infra/database-engine/postgres-index-ordering.js";
import { postgresTranscriptSearchFunctionSql } from "../infra/database-engine/postgres-search-schema.js";
import { VERSION } from "../version.js";
import {
  AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION,
  agentActiveEventFactsPostgresMigration,
  withoutAgentPostgresActiveEventFacts,
} from "./openclaw-agent-active-event-facts-schema.js";
import {
  agentCacheProjectionMigrationSql,
  withLegacyAgentCacheIndexes,
} from "./openclaw-agent-cache-projection.js";
import {
  agentColdArchiveChunksPostgresMigration,
  withoutAgentPostgresColdArchiveChunks,
} from "./openclaw-agent-cold-archive-chunks-schema.js";
import {
  agentColdNavigationPostgresMigration,
  withoutAgentPostgresColdNavigation,
} from "./openclaw-agent-cold-navigation-schema.js";
import {
  AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  agentContinuationLineagePostgresSql,
  withoutAgentContinuationLineagePostgresSchema,
} from "./openclaw-agent-continuation-lineage-schema.js";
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
} from "./openclaw-agent-db-contract.js";
import {
  AGENT_INDEX_RETIREMENT_SQL,
  withLegacyAgentPostgresIndexes,
} from "./openclaw-agent-index-retirement-migration.js";
import {
  AGENT_MEMBER_ACCESS_SCHEMA_VERSION,
  AGENT_MEMBER_ACCESS_POSTGRES_MIGRATION_SQL,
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
import {
  AGENT_SEARCH_CASE_POSTGRES_SQL,
  AGENT_TEXT_SEARCH_POSTGRES_SQL,
} from "./openclaw-agent-text-search-migration.js";
import {
  AGENT_TOOL_USAGE_SCHEMA_VERSION,
  agentToolUsagePostgresMigration,
  withoutAgentPostgresToolUsage,
} from "./openclaw-agent-tool-usage-schema.js";
import {
  agentTrajectoryArchivePostgresMigration,
  withoutAgentPostgresTrajectoryArchive,
} from "./openclaw-agent-trajectory-archive-schema.js";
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
import {
  AGENT_ARCHIVE_UNDO_SCHEMA_VERSION,
  AGENT_CACHE_PROJECTION_SCHEMA_VERSION,
  AGENT_SEARCH_CASE_SCHEMA_VERSION,
  AGENT_STRICT_READER_FLOOR,
  AGENT_TRAJECTORY_ARCHIVE_SCHEMA_VERSION,
  AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION,
  AGENT_TRANSCRIPT_SEARCH_OVERFLOW_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { agentPostgresRuntime } from "./postgres-schema.generated/agent-runtime.js";

export function withoutAgentPostgresArchiveUndo(schema: string): string {
  return schema.replace('  "archive_undo_marker" text COLLATE "C",\n', "");
}

export function createAgentPostgresMigrations(
  agentPostgresSql: string,
): StoreSchema["postgresMigrations"] {
  const agentPostgresAuthoritySql = withoutAgentContinuationLineagePostgresSchema(agentPostgresSql);
  const agentPostgresV49Sql =
    withoutSessionRecipientAuthorityPostgresSchema(agentPostgresAuthoritySql);
  const agentPostgresV48Sql = withLegacyAgentCacheIndexes(
    agentPostgresV49Sql,
    agentPostgresRuntime.v48CacheIndexes,
  );
  const agentPostgresV47Sql = withoutAgentPostgresTrajectoryArchive(agentPostgresV48Sql);
  const transcriptTriggerSchema = {
    postgres: agentPostgresV47Sql,
    postgresVectorDecoderVersion: 2,
    postgresVectorSearchVersion: 2,
    postgresTextSearchVersion: 2,
  } as const;
  const agentPostgresV44Sql = withoutAgentPostgresArchiveUndo(agentPostgresV47Sql);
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
      minReader: AGENT_STRICT_READER_FLOOR,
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
      minReader: AGENT_STRICT_READER_FLOOR,
      fromSchema: {
        postgres: agentPostgresV44Sql,
        postgresVectorDecoderVersion: 2,
        postgresVectorSearchVersion: 2,
        postgresTextSearchVersion: 2,
      },
      schema: transcriptTriggerSchema,
      sql: `ALTER TABLE session_nodes ADD COLUMN archive_undo_marker TEXT COLLATE "C";
        UPDATE schema_meta SET schema_version = ${AGENT_ARCHIVE_UNDO_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_TRANSCRIPT_SEARCH_OVERFLOW_SCHEMA_VERSION,
      minReader: AGENT_STRICT_READER_FLOOR,
      fromSchema: transcriptTriggerSchema,
      schema: transcriptTriggerSchema,
      sql: `${postgresTranscriptSearchFunctionSql}
        UPDATE schema_meta SET schema_version = ${AGENT_TRANSCRIPT_SEARCH_OVERFLOW_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_SEARCH_CASE_SCHEMA_VERSION,
      minReader: AGENT_STRICT_READER_FLOOR,
      fromSchema: transcriptTriggerSchema,
      schema: { ...transcriptTriggerSchema, postgresTextSearchVersion: 3 },
      sql: `${AGENT_SEARCH_CASE_POSTGRES_SQL}
        UPDATE schema_meta SET schema_version = ${AGENT_SEARCH_CASE_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_TRAJECTORY_ARCHIVE_SCHEMA_VERSION,
      minReader: AGENT_STRICT_READER_FLOOR,
      fromSchema: { ...transcriptTriggerSchema, postgresTextSearchVersion: 3 },
      schema: {
        ...transcriptTriggerSchema,
        postgres: agentPostgresV48Sql,
        postgresTextSearchVersion: 3,
      },
      sql: `${agentTrajectoryArchivePostgresMigration(agentPostgresV48Sql)}
        UPDATE schema_meta SET schema_version = ${AGENT_TRAJECTORY_ARCHIVE_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_CACHE_PROJECTION_SCHEMA_VERSION,
      minReader: AGENT_STRICT_READER_FLOOR,
      fromSchema: {
        ...transcriptTriggerSchema,
        postgres: agentPostgresV48Sql,
        postgresTextSearchVersion: 3,
      },
      schema: {
        ...transcriptTriggerSchema,
        postgres: agentPostgresV49Sql,
        postgresTextSearchVersion: 3,
      },
      sql: `${agentCacheProjectionMigrationSql(agentPostgresRuntime.v48CacheIndexes)}
        UPDATE schema_meta SET schema_version = ${AGENT_CACHE_PROJECTION_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION,
      minReader: AGENT_STRICT_READER_FLOOR,
      fromSchema: {
        ...transcriptTriggerSchema,
        postgres: agentPostgresV49Sql,
        postgresTextSearchVersion: 3,
      },
      schema: {
        ...transcriptTriggerSchema,
        postgres: agentPostgresV49Sql,
        postgresTextSearchVersion: 3,
      },
      sql: `UPDATE schema_meta SET schema_version = ${AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
      minReader: AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
      fromSchema: {
        ...transcriptTriggerSchema,
        postgres: agentPostgresV49Sql,
        postgresTextSearchVersion: 3,
      },
      schema: {
        ...transcriptTriggerSchema,
        postgres: agentPostgresAuthoritySql,
        postgresTextSearchVersion: 3,
      },
      sql: `${sessionRecipientAuthorityPostgresSql(agentPostgresAuthoritySql)}
        UPDATE schema_meta SET schema_version = ${AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
    {
      version: AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
      minReader: AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
      fromSchema: {
        ...transcriptTriggerSchema,
        postgres: agentPostgresAuthoritySql,
        postgresTextSearchVersion: 3,
      },
      schema: {
        ...transcriptTriggerSchema,
        postgres: agentPostgresSql,
        postgresTextSearchVersion: 3,
      },
      sql: `ALTER TABLE session_nodes ADD COLUMN owner_lineage_id text COLLATE "C";
        ${agentContinuationLineagePostgresSql(agentPostgresSql)}
        UPDATE schema_meta SET schema_version = ${AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION},
          app_version = '${VERSION.replaceAll("'", "''")}',
          updated_at = CAST(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000 AS bigint)
        WHERE meta_key = 'primary';`,
    },
  ];
}
