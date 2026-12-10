import type { DatabaseSync } from "node:sqlite";
import { ensureColumn } from "../../state/openclaw-state-db-schema-helpers.js";
import {
  CONTENT_VERSION_KEY,
  readStateSchemaMinReader,
} from "../../state/openclaw-state-db-schema-version.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../kysely-sync.js";
import type { PortEndpoint } from "./port-types.js";
import { pgSearchName } from "./postgres-search-schema.js";
import { DatabasePortDataError } from "./postgres-store-metadata.js";
import { isValidSchemaMinReader } from "./schema-floor.js";

type PortStateDatabase = {
  config_machine_state: DB["config_machine_state"] & { min_reader?: number | null };
};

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
  const result = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<PortStateDatabase>(db)
      .updateTable("config_machine_state")
      .set({ min_reader: minReader })
      .where("state_key", "=", CONTENT_VERSION_KEY),
  );
  if (result.numAffectedRows !== 1n) {
    throw new DatabasePortDataError("Missing shared-state port content marker");
  }
}
