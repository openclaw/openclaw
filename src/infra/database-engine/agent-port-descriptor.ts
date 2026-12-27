import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { MEMORY_PATH_POSTGRES_INDEXES } from "../../../packages/memory-host-sdk/src/host/memory-path-postgres.js";
import {
  memoryStandingIntentSearchSchema,
  memoryTextSearchSchema,
  memoryVectorSearchSchema,
} from "../../../packages/memory-host-sdk/src/host/memory-search-schema.js";
import { readTranscriptPayload } from "../../config/sessions/transcript-payload.js";
import { deriveTranscriptPredicateFields } from "../../config/sessions/transcript-predicate-fields.js";
import {
  AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION,
  withoutAgentPostgresActiveEventFacts,
} from "../../state/openclaw-agent-active-event-facts-schema.js";
import {
  backfillOpenVoiceSql,
  openVoiceColumns,
  openVoiceTrigger,
  withLegacyAgentCacheIndexes,
} from "../../state/openclaw-agent-cache-projection.js";
import { withoutAgentPostgresColdArchiveChunks } from "../../state/openclaw-agent-cold-archive-chunks-schema.js";
import { withoutAgentPostgresColdNavigation } from "../../state/openclaw-agent-cold-navigation-schema.js";
import {
  AGENT_CONTINUATION_LINEAGE_TABLES,
  withoutAgentContinuationLineagePostgresSchema,
} from "../../state/openclaw-agent-continuation-lineage-schema.js";
import {
  AGENT_CREATION_OPERATIONS_SCHEMA_VERSION,
  withoutAgentPostgresCreationOperations,
} from "../../state/openclaw-agent-creation-operations-schema.js";
import { FIRST_USE_ADDITIVE_AGENT_COLUMN_DEFINITIONS } from "../../state/openclaw-agent-db-additive-columns.js";
import {
  AGENT_COLD_ARCHIVE_CHUNKS_SCHEMA_VERSION,
  AGENT_COLD_NAVIGATION_SCHEMA_VERSION,
  AGENT_MEMORY_REVISION_SCHEMA_VERSION,
  AGENT_VECTOR_DECODER_SCHEMA_VERSION,
  AGENT_TEXT_SEARCH_SCHEMA_VERSION,
  AGENT_VECTOR_SEARCH_SCHEMA_VERSION,
  OPENCLAW_AGENT_SCHEMA_VERSION,
} from "../../state/openclaw-agent-db-contract.js";
import { agentEngineSchema, openAgentEngineStore } from "../../state/openclaw-agent-db-engine.js";
import { runWithAgentDatabaseMaintenanceAuthority } from "../../state/openclaw-agent-db-lease.js";
import { AGENT_SCHEMA_COMPATIBILITY } from "../../state/openclaw-agent-db-schema-compatibility.js";
import {
  assertExistingAgentSchemaOwner,
  assertOpenClawAgentSchemaContains,
  assertSupportedAgentSchemaVersion,
  getOpenClawAgentMigrationSchema,
  hasPendingCurrentVersionAgentDatabaseMigration,
  readExistingAgentSchemaMeta,
} from "../../state/openclaw-agent-db-schema-helpers.js";
import { ensureOpenClawAgentDatabaseSchema } from "../../state/openclaw-agent-db-schema.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { withLegacyAgentPostgresIndexes } from "../../state/openclaw-agent-index-retirement-migration.js";
import {
  AGENT_MEMBER_ACCESS_SCHEMA_VERSION,
  withoutAgentPostgresMemberAccess,
} from "../../state/openclaw-agent-member-access-schema.js";
import { withLegacyAgentPostgresMemoryPaths } from "../../state/openclaw-agent-memory-path-migration.js";
import {
  LEGACY_MEMORY_REVISION_SQLITE_TRIGGERS,
  withLegacyAgentPostgresMemoryRevisionTriggers,
} from "../../state/openclaw-agent-memory-revision-migration.js";
import {
  AGENT_PENDING_INPUT_ENDINGS_SCHEMA_VERSION,
  withoutAgentPostgresPendingInputEndings,
} from "../../state/openclaw-agent-pending-input-endings-schema.js";
import { withoutAgentPostgresArchiveUndo } from "../../state/openclaw-agent-postgres-migrations.js";
import {
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  RECIPIENT_AUTHORITY_TABLE,
  withoutSessionRecipientAuthorityPostgresSchema,
} from "../../state/openclaw-agent-recipient-authority-schema.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "../../state/openclaw-agent-schema.js";
import { agentTranscriptSearchSchema } from "../../state/openclaw-agent-search-schema.js";
import { SESSION_TRANSCRIPT_COLD_CLEANUP_MARKS_TABLE } from "../../state/openclaw-agent-session-transcript-archive-schema.js";
import {
  AGENT_TOOL_USAGE_SCHEMA_VERSION,
  withoutAgentPostgresToolUsage,
} from "../../state/openclaw-agent-tool-usage-schema.js";
import { withoutAgentPostgresTrajectoryArchive } from "../../state/openclaw-agent-trajectory-archive-schema.js";
import { withLegacyAgentPostgresTrajectoryStorage } from "../../state/openclaw-agent-trajectory-storage-migration.js";
import { TRANSCRIPT_REPORT_RUN_TABLES } from "../../state/openclaw-agent-transcript-report-runs-schema.js";
import { withLegacyAgentPostgresWriteLayout } from "../../state/openclaw-agent-write-layout-migration.js";
import {
  AGENT_ARCHIVE_UNDO_SCHEMA_VERSION,
  AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  AGENT_SEARCH_CASE_SCHEMA_VERSION,
  AGENT_CACHE_PROJECTION_SCHEMA_VERSION,
  AGENT_TRAJECTORY_ARCHIVE_SCHEMA_VERSION,
  AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION,
} from "../../state/openclaw-schema-versions.js";
import { ensureColumn } from "../../state/openclaw-state-db-schema-helpers.js";
import metadata from "../../state/postgres-schema.generated/agent-port.json" with { type: "json" };
import { agentPostgresRuntime } from "../../state/postgres-schema.generated/agent-runtime.js";
import { agentSearchPostgresRuntime } from "../../state/postgres-schema.generated/agent-search-runtime.js";
import manifest from "../../state/postgres-schema.generated/manifest.json" with { type: "json" };
import { readTrajectoryPayload } from "../../trajectory/runtime-payload.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../kysely-sync.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { LEGACY_USAGE_COST_PARTITION_SCOPE } from "../session-cost-usage-partitions.js";
import { parseSqliteTableDefinition } from "../sqlite-schema-contract-assembly.js";
import { admitSqliteSchema, getAdmittedSqliteSchemaFacts } from "../sqlite-schema-facts.js";
import { normalizeSchemaSql, normalizeSqlWhitespace, readSqlToken } from "../sqlite-schema-sql.js";
import { runSqliteImmediateTransactionSync } from "../sqlite-transaction.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { readAgentPortMinReader, writeAgentSqliteMinReader } from "./agent-port-floor.js";
import {
  AGENT_PORT_PROJECTION_TABLES,
  rebuildAgentPortProjections,
} from "./agent-port-projections.js";
import { withDatabaseEngineSelection } from "./context.js";
import type { SearchSchema } from "./contract.js";
import {
  DatabasePortDataError,
  pendingSqliteColumns,
  type PortDescriptor,
  type PortEndpoint,
  type PortTable,
} from "./port-descriptor.js";
import { withLegacyPostgresIndexOrdering } from "./postgres-index-ordering.js";
import { pgSearchName, postgresSearchSql } from "./postgres-search-schema.js";
import { resolveDatabaseFamilyEngines } from "./registry.js";

function postgresTextSearchVersion(version: number) {
  return version >= AGENT_SEARCH_CASE_SCHEMA_VERSION
    ? 3
    : version >= AGENT_TEXT_SEARCH_SCHEMA_VERSION
      ? 2
      : 1;
}

function hasRetiredRecoveryColumn(db: DatabaseSync): boolean {
  admitSqliteSchema(db);
  const sql = getAdmittedSqliteSchemaFacts(db)?.tableSql.get("session_pending_inputs");
  if (!sql) {
    return false;
  }
  const actual = parseSqliteTableDefinition(sql, "session_pending_inputs").columns.get(
    "recovery_intent_json",
  );
  const name = actual && readSqlToken(actual, 0);
  if (!actual || !name) {
    return false;
  }
  return AGENT_SCHEMA_COMPATIBILITY.allowedColumnDefinitions[
    "session_pending_inputs.recovery_intent_json"
  ].some((definition) => {
    const expectedName = readSqlToken(definition, 0);
    return (
      expectedName &&
      normalizeSqlWhitespace(definition.slice(expectedName.end)).toUpperCase() ===
        normalizeSqlWhitespace(actual.slice(name.end)).toUpperCase()
    );
  });
}

async function admitAgentSourceSearchSchemas(
  source: Extract<PortEndpoint, { engine: "postgres" }>,
): Promise<{ version: number; schemas: SearchSchema[] } | undefined> {
  const row = (
    await source.db.query<{ metadata: { version: number; search_extensions?: string | null } }>(
      `SELECT to_jsonb(meta) AS metadata
       FROM ${pgSearchName(source.namespace)}.openclaw_schema_meta AS meta WHERE store = 'agent'`,
    )
  ).rows[0];
  let parsed: unknown;
  try {
    parsed = JSON.parse(row?.metadata.search_extensions ?? "{}");
  } catch {
    throw new DatabasePortDataError("Malformed agent search-extension metadata");
  }
  const definitions = asOptionalRecord(parsed);
  if (!definitions) {
    throw new DatabasePortDataError("Invalid agent search-extension metadata");
  }
  const schemas: SearchSchema[] = [];
  for (const [name, definition] of Object.entries(definitions)) {
    const value = asOptionalRecord(definition);
    let expected: SearchSchema | undefined;
    if (name === "memory.text") {
      const body = asOptionalRecord(asOptionalRecord(value?.text)?.body);
      const mode = asOptionalRecord(body?.postgres)?.mode;
      expected = memoryTextSearchSchema(mode === "trigram" ? "trigram" : "unicode61");
    } else if (name === "memory.standing-intents") {
      expected = memoryStandingIntentSearchSchema;
    } else if (name === "memory.vector") {
      const chunks = asOptionalRecord(asOptionalRecord(value?.vector)?.chunks);
      const dimensions = asOptionalRecord(chunks?.postgres)?.dimensions;
      if (
        typeof dimensions === "number" &&
        Number.isInteger(dimensions) &&
        dimensions >= 1 &&
        dimensions <= 16_000
      ) {
        expected = memoryVectorSearchSchema(dimensions);
      }
    }
    if (!expected || !isDeepStrictEqual(definition, expected)) {
      throw new DatabasePortDataError(
        "Unknown or changed agent search extension; matching memory owner required",
      );
    }
    schemas.push(expected);
  }
  if (!schemas.length) {
    return undefined;
  }
  return { version: row!.metadata.version, schemas };
}

const agentRebuildableRelations: NonNullable<
  PortDescriptor["postgresRebuildableRelations"]
> = async (source) => {
  const admitted = await admitAgentSourceSearchSchemas(source);
  return (
    admitted?.schemas.flatMap((schema) =>
      Object.values(schema.vector ?? {}).map((index) => index.table),
    ) ?? []
  );
};

const agentSourceSearchPostData: NonNullable<PortDescriptor["postgresSourcePostData"]> = async (
  source,
) => {
  const admitted = await admitAgentSourceSearchSchemas(source);
  if (!admitted) {
    return undefined;
  }
  const { version, schemas } = admitted;
  return (namespace) => {
    const shared = { text: true, vector: false };
    return schemas
      .map((schema) => {
        const sql = postgresSearchSql(
          schema,
          namespace,
          shared,
          version >= AGENT_VECTOR_DECODER_SCHEMA_VERSION ? 2 : 1,
          version >= AGENT_VECTOR_SEARCH_SCHEMA_VERSION ? 2 : 1,
          postgresTextSearchVersion(version),
        );
        shared.vector ||= Object.keys(schema.vector ?? {}).length > 0;
        return sql;
      })
      .join("\n;\n");
  };
};

export async function loadAgentPortDescriptor(
  sourceVersion = agentEngineSchema.version,
): Promise<PortDescriptor> {
  if (sourceVersion !== agentEngineSchema.version) {
    const backup = agentEngineSchema.postgresMigrations?.find(
      (step) => step.version === sourceVersion + 1,
    )?.backup;
    if (backup?.version === sourceVersion && backup.id === "agent") {
      return backup;
    }
    // Schema 51 (continuation) adds recipient authority, absent in upstream v50 and earlier.
    if (
      backup ||
      OPENCLAW_AGENT_SCHEMA_VERSION !== AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION ||
      ![
        27,
        28,
        29,
        30,
        31,
        32,
        33,
        34,
        35,
        36,
        37,
        38,
        39,
        40,
        41,
        42,
        43,
        44,
        45,
        46,
        47,
        AGENT_TRAJECTORY_ARCHIVE_SCHEMA_VERSION,
        AGENT_CACHE_PROJECTION_SCHEMA_VERSION,
        AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION,
        AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
      ].includes(sourceVersion)
    ) {
      throw new DatabasePortDataError(
        `Missing agent PostgreSQL backup descriptor for version ${sourceVersion}`,
      );
    }
  }
  const isColumn = (
    fact: (typeof agentPostgresRuntime.expectedCatalog)[number],
  ): fact is typeof fact & { value: PortTable["columns"][number] } => fact.kind === "column";
  const historical = sourceVersion !== agentEngineSchema.version;
  const legacyColdArchive = sourceVersion < AGENT_COLD_ARCHIVE_CHUNKS_SCHEMA_VERSION;
  const legacyCreation = sourceVersion < AGENT_CREATION_OPERATIONS_SCHEMA_VERSION;
  const legacyActiveFacts = sourceVersion < AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION;
  const legacyToolUsage = sourceVersion < AGENT_TOOL_USAGE_SCHEMA_VERSION;
  const legacyArchiveUndo = sourceVersion < AGENT_ARCHIVE_UNDO_SCHEMA_VERSION;
  const legacyMemberAccess = sourceVersion < AGENT_MEMBER_ACCESS_SCHEMA_VERSION;
  const legacyPendingEndings = sourceVersion < AGENT_PENDING_INPUT_ENDINGS_SCHEMA_VERSION;
  const legacyTrajectory = sourceVersion < 30;
  const legacyCache = sourceVersion < AGENT_CACHE_PROJECTION_SCHEMA_VERSION;
  const cacheColumn = (table: string, name: string) =>
    table === "cache_entries" && openVoiceColumns.some((c) => c.name === name);
  const legacyArchive = sourceVersion < AGENT_TRAJECTORY_ARCHIVE_SCHEMA_VERSION;
  const hasRecipientAuthority = sourceVersion >= AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION;
  const legacyLineage = sourceVersion < AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION;
  const laterLineageTable = (name: string) =>
    legacyLineage && AGENT_CONTINUATION_LINEAGE_TABLES.some((table) => table === name);
  const laterArchiveTable = (name: string) =>
    legacyArchive && (name === "trajectory_archive_runs" || name === "trajectory_archive_state");
  const catalog = agentPostgresRuntime.expectedCatalog
    .map((fact) => ({ ...fact }))
    .filter(
      (fact) =>
        (hasRecipientAuthority || fact.table !== RECIPIENT_AUTHORITY_TABLE) &&
        !laterLineageTable(fact.table) &&
        !(legacyLineage && isColumn(fact) && fact.value.name === "owner_lineage_id") &&
        !(legacyCache && isColumn(fact) && cacheColumn(fact.table, fact.value.name)) &&
        !laterArchiveTable(fact.table) &&
        !(
          legacyArchiveUndo &&
          fact.table === "session_nodes" &&
          isColumn(fact) &&
          fact.value.name === "archive_undo_marker"
        ) &&
        !(
          legacyMemberAccess &&
          fact.table === "session_members" &&
          isColumn(fact) &&
          fact.value.name === "access"
        ) &&
        !(
          legacyPendingEndings &&
          fact.table === "session_pending_inputs" &&
          isColumn(fact) &&
          ["end_cause", "origin_source_json"].includes(fact.value.name)
        ) &&
        !(legacyToolUsage && fact.table === "agent_tool_usage") &&
        !(legacyColdArchive && fact.table === "session_transcript_cold_archive_chunks") &&
        !(legacyCreation && fact.table === "session_creation_operations") &&
        !(legacyActiveFacts && fact.table === "session_transcript_active_event_facts") &&
        (!legacyTrajectory ||
          fact.table !== "trajectory_runtime_events" ||
          !isColumn(fact) ||
          !["event_utf8_bytes", "event_payload", "event_codec"].includes(fact.value.name)),
    );
  if (legacyMemberAccess) {
    const checks = catalog.find(
      (fact) => fact.table === "session_members" && fact.kind === "checks",
    );
    if (checks) {
      checks.value = 0;
    }
  }
  const columns = catalog
    .filter(isColumn)
    .filter((fact) => !cacheColumn(fact.table, fact.value.name));
  const portSql = (sql: string) =>
    legacyCache ? withLegacyAgentCacheIndexes(sql, agentPostgresRuntime.v48CacheIndexes) : sql;
  const keys = catalog.filter(
    (fact): fact is typeof fact & { value: string[] } => fact.kind === "primaryKey",
  );
  const descriptor: PortDescriptor = {
    id: "agent",
    version: OPENCLAW_AGENT_SCHEMA_VERSION,
    minimumPostgresVersion: manifest.minimumPostgresVersion,
    sqlite: OPENCLAW_AGENT_SCHEMA_SQL.replace(/^INSERT OR IGNORE INTO[^;]+;/gm, ""),
    tables: [
      ...metadata.tables
        .filter(({ name }) => hasRecipientAuthority || name !== RECIPIENT_AUTHORITY_TABLE)
        .filter(
          ({ name }) =>
            !laterLineageTable(name) &&
            !laterArchiveTable(name) &&
            !(legacyToolUsage && name === "agent_tool_usage") &&
            !(legacyColdArchive && name === "session_transcript_cold_archive_chunks") &&
            !(legacyCreation && name === "session_creation_operations") &&
            !(legacyActiveFacts && name === "session_transcript_active_event_facts"),
        )
        .map(({ name, identities }) => ({
          name,
          identities,
          columns: columns
            .filter((fact) => fact.table === name)
            .map((fact) => ({ name: fact.value.name, type: fact.value.type })),
          pk: keys.find((fact) => fact.table === name)?.value ?? [],
        })),
      ...metadata.sqliteTables,
    ],
    triggers: metadata.triggers.map(({ name, table, range }) => ({
      name,
      table,
      sql: OPENCLAW_AGENT_SCHEMA_SQL.slice(range[0], range[1])
        .replace("IF NOT EXISTS ", "")
        .replace(/;$/, ""),
    })),
    preData:
      portSql(agentPostgresRuntime.sql.slice(...metadata.preData)) + agentSearchPostgresRuntime.sql,
    sqliteSourceOnlyColumns: { schema_meta: ["min_reader"] },
    readMinReader: readAgentPortMinReader,
    writeSqliteMinReader: writeAgentSqliteMinReader,
    omittedSqliteTriggers: AGENT_SCHEMA_COMPATIBILITY.optionalCanonicalTriggerGroups.flatMap(
      (group) =>
        group.triggers.map((trigger) => ({
          name: trigger.name,
          table: group.tableName,
          sql: normalizeSchemaSql(trigger.sql.replace("main.", ""))!,
        })),
    ),
    postData:
      `DO $voice$ DECLARE cache_key text; BEGIN
      SELECT key INTO cache_key FROM cache_entries WHERE scope = 'talk-client-voice-sessions'
        AND value_json IS JSON AND NOT (value_json IS JSON WITH UNIQUE KEYS) LIMIT 1;
      IF FOUND THEN RAISE EXCEPTION 'Agent port refused duplicate-key voice JSON; cache key SHA-256 %',
        encode(sha256(convert_to(cache_key, 'UTF8')), 'hex')
        USING HINT = 'Repair through the voice store owner.'; END IF;
    END $voice$;\n` +
      portSql(agentPostgresRuntime.sql.slice(...metadata.postData)) +
      (legacyCache ? "" : "\n" + backfillOpenVoiceSql(agentPostgresRuntime.v48CacheIndexes)),
    postgresOnlyTriggers: legacyCache ? [] : [{ name: openVoiceTrigger, table: "cache_entries" }],
    postgresPostData: (namespace) =>
      postgresSearchSql(
        agentTranscriptSearchSchema,
        namespace,
        {},
        1,
        1,
        postgresTextSearchVersion(sourceVersion),
        sourceVersion,
      ),
    postgresSourcePostData: agentSourceSearchPostData,
    postgresDerivedTables: ["session_transcript_fts"],
    postgresRebuildableRelations: agentRebuildableRelations,
    postgresDerivedViews:
      sourceVersion >= AGENT_SEARCH_CASE_SCHEMA_VERSION ? ["openclaw_search_case_map"] : [],
    expectedCatalog: catalog,
    projections: [
      {
        tables: [
          ...AGENT_PORT_PROJECTION_TABLES,
          SESSION_TRANSCRIPT_COLD_CLEANUP_MARKS_TABLE,
          ...TRANSCRIPT_REPORT_RUN_TABLES,
          ...metadata.sqliteTables.map((table) => table.name),
          ...AGENT_PORT_PROJECTION_TABLES.flatMap((name) =>
            [
              "_data",
              "_idx",
              "_content",
              "_docsize",
              "_config",
              "_info",
              "_chunks",
              "_rowids",
              "_vector_chunks00",
            ].map((suffix) => name + suffix),
          ),
        ],
        rebuild: rebuildAgentPortProjections,
      },
    ],
    decodeSqlite: {
      trajectory_runtime_events(row) {
        if (row.event_codec == null) {
          return row;
        }
        if (!(row.event_payload instanceof Uint8Array) || typeof row.event_codec !== "string") {
          throw new DatabasePortDataError("Invalid compressed trajectory payload");
        }
        return {
          ...row,
          event_json: readTrajectoryPayload({
            event_json: "",
            event_payload: row.event_payload,
            event_codec: row.event_codec,
            event_utf8_bytes: Number(row.event_utf8_bytes),
          }),
          event_payload: null,
          event_codec: null,
        };
      },
      transcript_events(row) {
        let decoded = row;
        if (row.event_zstd != null) {
          if (!(row.event_zstd instanceof Uint8Array)) {
            throw new DatabasePortDataError("Invalid compressed transcript payload");
          }
          decoded = {
            ...row,
            event_json: readTranscriptPayload({
              event_json: null,
              event_zstd: row.event_zstd,
              event_utf8_bytes: Number(row.event_utf8_bytes),
            }),
            event_zstd: null,
          };
        }
        return decoded.navigation_type == null &&
          decoded.navigation_valid !== 0 &&
          decoded.navigation_valid !== 0n &&
          typeof decoded.event_json === "string"
          ? { ...decoded, ...deriveTranscriptPredicateFields(decoded.event_json) }
          : decoded;
      },
    },
    inspectSqliteSource(db) {
      admitSqliteSchema(db);
      const owner = readExistingAgentSchemaMeta(db);
      if (!owner?.agentId) {
        throw new DatabasePortDataError("Agent port requires schema ownership metadata");
      }
      assertExistingAgentSchemaOwner(owner, owner.agentId, "agent port source");
      const version = assertSupportedAgentSchemaVersion(db, "agent port source");
      if (owner.schemaVersion !== version) {
        throw new DatabasePortDataError(
          "Agent schema markers disagree; stop the Gateway and preserve the state directory. Restore a verified backup into a fresh directory with openclaw backup restore <archive.tar.gz> --target <fresh-directory>, or see https://docs.openclaw.ai/cli/update/repair-and-recovery#agent-schema-markers-disagree.",
        );
      }
      const needsIndexRepair = assertOpenClawAgentSchemaContains(
        db,
        "agent port source",
        getOpenClawAgentMigrationSchema(version),
        version < 23 ? "legacy" : "current",
        true,
      );
      const hasRetiredUsagePartitions = executeSqliteQueryTakeFirstSync(
        db,
        getNodeSqliteKysely<Pick<DB, "cache_entries">>(db)
          .selectFrom("cache_entries")
          .select("scope")
          .where("scope", "=", LEGACY_USAGE_COST_PARTITION_SCOPE)
          .limit(1),
      );
      return {
        version,
        migrationRequired:
          version !== OPENCLAW_AGENT_SCHEMA_VERSION ||
          needsIndexRepair ||
          Boolean(hasRetiredUsagePartitions) ||
          hasRetiredRecoveryColumn(db) ||
          hasPendingCurrentVersionAgentDatabaseMigration(db),
        pendingColumns: pendingSqliteColumns(db, FIRST_USE_ADDITIVE_AGENT_COLUMN_DEFINITIONS),
        pendingTables: AGENT_SCHEMA_COMPATIBILITY.allowedMissingTables.filter(
          (name) =>
            descriptor.tables.some((table) => table.name === name) &&
            !getAdmittedSqliteSchemaFacts(db)?.tables.has(name),
        ),
      };
    },
    async migrateSqliteSource(file, _version, assertCurrent) {
      using db = openNodeSqliteDatabase(file);
      const agentId = readExistingAgentSchemaMeta(db)?.agentId;
      if (!agentId) {
        throw new DatabasePortDataError("Private agent copy has no owner");
      }
      await withDatabaseEngineSelection(
        { effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "sqlite" } }) },
        () =>
          runWithAgentDatabaseMaintenanceAuthority(
            {
              signal: new AbortController().signal,
              assertCurrent,
              assertOwned: assertCurrent,
              assertOwnedInTransaction: assertCurrent,
              renew: assertCurrent,
            },
            file,
            async () => {
              ensureOpenClawAgentDatabaseSchema(db, { agentId, register: false });
              for (const {
                tableName,
                columnName,
                dataType,
              } of FIRST_USE_ADDITIVE_AGENT_COLUMN_DEFINITIONS) {
                ensureColumn(db, tableName, `${columnName} ${dataType}`);
              }
              runSqliteImmediateTransactionSync(db, () => {
                assertCurrent();
                if (hasRetiredRecoveryColumn(db)) {
                  // sqlite-allow-raw -- Retired-column migration on the private copy after canonical admission.
                  db.exec("ALTER TABLE session_pending_inputs DROP COLUMN recovery_intent_json");
                }
                // sqlite-allow-raw -- Complete canonical first-use schema DDL for port verification.
                db.exec(descriptor.sqlite);
              });
              executeSqliteQuerySync(
                db,
                getNodeSqliteKysely<Pick<DB, "cache_entries">>(db)
                  .deleteFrom("cache_entries")
                  .where("scope", "=", LEGACY_USAGE_COST_PARTITION_SCOPE),
              );
            },
          ),
      );
    },
    async admit(file, input) {
      withDatabaseEngineSelection(
        {
          effectiveEngines: resolveDatabaseFamilyEngines({
            database: { engine: input ? "postgres" : "sqlite" },
          }),
          postgres: input,
        },
        () =>
          withEngineStoreAdmission(() => {
            using anchor = openNodeSqliteDatabase(file);
            if (input) {
              const selected = openAgentEngineStore(anchor, undefined, file, true);
              if (selected !== anchor) {
                selected.close();
              }
            } else {
              const agentId = readExistingAgentSchemaMeta(anchor)?.agentId;
              if (!agentId) {
                throw new DatabasePortDataError("Restored agent has no owner");
              }
              assertOpenClawAgentSchemaContains(anchor, file, OPENCLAW_AGENT_SCHEMA_SQL);
            }
          }),
      );
    },
  };
  if (!historical) {
    return descriptor;
  }
  const legacyRevision = sourceVersion < AGENT_MEMORY_REVISION_SCHEMA_VERSION;
  // A source below the authority step has no authority table, matching its expected catalog.
  const beforeLineage = withoutAgentContinuationLineagePostgresSchema(descriptor.preData);
  const preData = hasRecipientAuthority
    ? beforeLineage
    : withoutSessionRecipientAuthorityPostgresSchema(beforeLineage);
  const withoutLegacyColdArchive = (sql: string) =>
    legacyColdArchive ? withoutAgentPostgresColdArchiveChunks(sql) : sql;
  const withoutLaterSchema = (sql: string) => {
    const archive = legacyArchive ? withoutAgentPostgresTrajectoryArchive(sql) : sql;
    const nodes = legacyArchiveUndo ? withoutAgentPostgresArchiveUndo(archive) : archive;
    const members = legacyMemberAccess ? withoutAgentPostgresMemberAccess(nodes) : nodes;
    const pendingInputs = legacyPendingEndings
      ? withoutAgentPostgresPendingInputEndings(members)
      : members;
    const toolUsage = legacyToolUsage
      ? withoutAgentPostgresToolUsage(pendingInputs)
      : pendingInputs;
    const activeFacts = legacyActiveFacts
      ? withoutAgentPostgresActiveEventFacts(toolUsage)
      : toolUsage;
    const creation = legacyCreation
      ? withoutAgentPostgresCreationOperations(activeFacts)
      : activeFacts;
    return sourceVersion < AGENT_COLD_NAVIGATION_SCHEMA_VERSION
      ? withoutAgentPostgresColdNavigation(creation)
      : creation;
  };
  let postData = legacyRevision
    ? withLegacyAgentPostgresMemoryRevisionTriggers(descriptor.postData)
    : descriptor.postData;
  postData = withoutAgentContinuationLineagePostgresSchema(postData);
  if (sourceVersion < 36) {
    postData = withLegacyAgentPostgresMemoryPaths(postData);
  }
  if (sourceVersion < 35) {
    postData = withLegacyPostgresIndexOrdering(
      postData,
      sourceVersion === 34 ? "schema-nullability" : "sqlite",
      preData,
    );
  }
  if (legacyTrajectory) {
    postData = withLegacyAgentPostgresTrajectoryStorage(postData);
  }
  if (sourceVersion < 29) {
    postData = withLegacyAgentPostgresIndexes(postData);
  }
  if (sourceVersion < 28) {
    postData = withLegacyAgentPostgresWriteLayout(postData);
  }
  return {
    ...descriptor,
    version: sourceVersion,
    sqlite: getOpenClawAgentMigrationSchema(sourceVersion).replace(
      /^INSERT OR IGNORE INTO[^;]+;/gm,
      "",
    ),
    triggers: [
      ...(descriptor.triggers ?? []),
      ...(legacyRevision
        ? LEGACY_MEMORY_REVISION_SQLITE_TRIGGERS.map((trigger) => ({
            name: trigger.name,
            table: trigger.table,
            sql: trigger.sql.replace("IF NOT EXISTS ", "").replace(/;$/, ""),
          }))
        : []),
    ],
    preData: withoutLaterSchema(
      withoutLegacyColdArchive(
        legacyTrajectory ? withLegacyAgentPostgresTrajectoryStorage(preData) : preData,
      ),
    ),
    postData: withoutLaterSchema(withoutLegacyColdArchive(postData)),
    expectedCatalog: catalog.map((fact) =>
      legacyCache && fact.table === "cache_entries" && fact.kind === "indexes"
        ? { table: fact.table, kind: fact.kind, value: Number(fact.value) + 1 }
        : legacyCreation &&
            fact.kind === "indexes" &&
            ["session_input_completions", "conversation_deliveries"].includes(fact.table)
          ? { table: fact.table, kind: fact.kind, value: Number(fact.value) - 1 }
          : sourceVersion < 36 && fact.kind === "indexes" && fact.table === "memory_index_sources"
            ? {
                table: fact.table,
                kind: fact.kind,
                value: Number(fact.value) - MEMORY_PATH_POSTGRES_INDEXES.length,
              }
            : sourceVersion < 29 &&
                fact.kind === "indexes" &&
                (fact.table === "session_nodes" || fact.table === "session_reactions")
              ? { table: fact.table, kind: fact.kind, value: Number(fact.value) + 1 }
              : sourceVersion < 28 &&
                  fact.table === "transcript_event_identities" &&
                  fact.kind === "indexes"
                ? { table: fact.table, kind: fact.kind, value: 5 }
                : fact,
    ),
    inspectSqliteSource: undefined,
    migrateSqliteSource: undefined,
    admit: undefined,
  };
}
