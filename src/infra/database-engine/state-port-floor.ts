import type { DatabaseSync } from "node:sqlite";
import { ensureColumn } from "../../state/openclaw-state-db-schema-helpers.js";
import {
  CONTENT_VERSION_KEY,
  readStateSchemaMinReader,
} from "../../state/openclaw-state-db-schema-version.js";
import type { PortEndpoint } from "./port-types.js";
import { pgSearchName } from "./postgres-search-schema.js";
import { DatabasePortDataError } from "./postgres-store-metadata.js";
import { isValidSchemaMinReader } from "./schema-floor.js";

/** Preserve the source's owner-recorded floor in the destination engine metadata. */
export async function readStatePortMinReader(
  source: PortEndpoint,
  version: number,
): Promise<number> {
  const recorded =
    source.engine === "sqlite"
      ? readStateSchemaMinReader(source.db)
      : (
          await source.db.query<{ metadata: { min_reader?: number | null } }>(
            `SELECT to_jsonb(meta) AS metadata
             FROM ${pgSearchName(source.namespace)}.openclaw_schema_meta AS meta WHERE store = 'state'`,
          )
        ).rows[0]?.metadata.min_reader;
  const minReader = recorded ?? version;
  if (!isValidSchemaMinReader(version, minReader)) {
    throw new DatabasePortDataError("Invalid shared-state port reader floor");
  }
  return minReader;
}

/** The content row is copied first; changing only its floor preserves the verified row digest. */
export function writeStateSqliteMinReader(db: DatabaseSync, minReader: number): void {
  ensureColumn(db, "config_machine_state", "min_reader INTEGER");
  // sqlite-allow-raw: the floor column travels through engine metadata, outside copied columns.
  const result = db
    .prepare("UPDATE config_machine_state SET min_reader = ? WHERE state_key = ?")
    .run(minReader, CONTENT_VERSION_KEY);
  if (Number(result.changes) !== 1) {
    throw new DatabasePortDataError("Missing shared-state port content marker");
  }
}
