import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { VERSION } from "../version.js";
import { AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION } from "./openclaw-agent-continuation-lineage-schema.js";
import { publishAgentSchemaMetadata } from "./openclaw-agent-db-metadata.js";
import type { DB as OpenClawAgentKyselyDatabase } from "./openclaw-agent-db.generated.js";
import { AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION } from "./openclaw-agent-recipient-authority-schema.js";
import { ensureColumn, tableHasColumn } from "./openclaw-state-db-schema-helpers.js";

// The additive admission metadata is deliberately independent of canonical application DDL.
type OpenClawAgentMetadataDatabase = {
  schema_meta: OpenClawAgentKyselyDatabase["schema_meta"] & { min_reader: number | null };
};

/**
 * Read-only: whether `persistAgentSchemaMetadata` with the same arguments would leave the
 * primary row unchanged (its upsert writes only when one of these facts differs).
 */
export function hasCurrentAgentSchemaMetadata(
  db: DatabaseSync,
  agentId: string,
  targetVersion: number,
  minReader = targetVersion,
): boolean {
  const strictFloorVersion =
    targetVersion >= AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION
      ? AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION
      : targetVersion >= AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION
        ? AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION
        : 0;
  const strictFloor = strictFloorVersion > 0;
  const effectiveMinReader = strictFloor ? Math.max(minReader, strictFloorVersion) : minReader;
  const lowerFloor = effectiveMinReader < targetVersion;
  const hasFloorColumn = tableHasColumn(db, "schema_meta", "min_reader");
  if ((lowerFloor || strictFloor) && !hasFloorColumn) {
    return false;
  }
  const row = db // sqlite-allow-raw -- Read-only metadata comparison.
    .prepare(
      `SELECT schema_version, app_version, agent_id${hasFloorColumn ? ", min_reader" : ""} FROM schema_meta WHERE meta_key = 'primary'`,
    )
    // SAFETY: the selected schema_meta columns are nullable scalars; each is compared, never trusted.
    .get() as
    | { schema_version: unknown; app_version: unknown; agent_id: unknown; min_reader?: unknown }
    | undefined;
  return (
    row !== undefined &&
    row.schema_version === targetVersion &&
    (!hasFloorColumn ||
      (row.min_reader ?? null) === (strictFloor || lowerFloor ? effectiveMinReader : null)) &&
    row.app_version === VERSION &&
    row.agent_id === agentId
  );
}

export function persistAgentSchemaMetadata(
  db: DatabaseSync,
  agentId: string,
  targetVersion: number,
  minReader = targetVersion,
): void {
  // Creation and migration callers already hold the schema writer transaction.
  const strictFloorVersion =
    targetVersion >= AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION
      ? AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION
      : targetVersion >= AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION
        ? AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION
        : 0;
  const strictFloor = strictFloorVersion > 0;
  const effectiveMinReader = strictFloor ? Math.max(minReader, strictFloorVersion) : minReader;
  const lowerFloor = effectiveMinReader < targetVersion;
  if (lowerFloor || strictFloor) {
    ensureColumn(db, "schema_meta", "min_reader INTEGER");
  }
  const hasFloor = lowerFloor || strictFloor || tableHasColumn(db, "schema_meta", "min_reader");
  const publishedMinReader = strictFloor || lowerFloor ? effectiveMinReader : null;
  const now = Date.now();
  const metadata = {
    role: "agent" as const,
    schema_version: targetVersion,
    ...(hasFloor ? { min_reader: publishedMinReader } : {}),
    agent_id: agentId,
    app_version: VERSION,
  };
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<OpenClawAgentMetadataDatabase>(db)
      .insertInto("schema_meta")
      .values({ meta_key: "primary", ...metadata, created_at: now, updated_at: now })
      .onConflict((conflict) =>
        conflict
          .column("meta_key")
          .doUpdateSet({ ...metadata, updated_at: now })
          // updated_at records when schema metadata last changed, not when
          // the database was last opened; unconditional bumps make every
          // open dirty the row and defeat no-change backup detection.
          .where((eb) =>
            eb.or([
              eb("schema_meta.schema_version", "!=", targetVersion),
              ...(hasFloor ? [eb("schema_meta.min_reader", "is not", publishedMinReader)] : []),
              eb("schema_meta.app_version", "is", null),
              eb("schema_meta.app_version", "!=", VERSION),
              eb("schema_meta.agent_id", "!=", agentId),
            ]),
          ),
      ),
  );
  publishAgentSchemaMetadata(db, {
    role: "agent",
    schemaVersion: targetVersion,
    ...(strictFloor || lowerFloor ? { minReader: effectiveMinReader } : {}),
    agentId,
  });
}
