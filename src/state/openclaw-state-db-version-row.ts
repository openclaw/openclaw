import {
  createSqliteQueryCache,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { SqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import type { DB } from "./openclaw-state-db.generated.js";

export const CONTENT_VERSION_KEY = "state.schema.contentVersion";

type StateSchemaVersionDatabase = Pick<DB, "config_machine_state" | "schema_meta">;
type StateSchemaVersionMetadataRow = {
  state_key?: string | null;
  value_json: string | null;
  min_reader?: unknown;
  app_version?: string | null;
};
export type StateSchemaContentVersionRowReader = (
  db: EngineConnection,
) => { value_json: string | null; min_reader?: unknown } | undefined;
function prepareContentVersionQuery(db: EngineConnection, includeWriter: boolean) {
  return prepareSqliteQuerySync<void, StateSchemaVersionMetadataRow>(db, () => {
    const query = getNodeSqliteKysely<StateSchemaVersionDatabase>(db);
    if (!includeWriter) {
      return query
        .selectFrom("config_machine_state")
        .selectAll()
        .where("state_key", "=", CONTENT_VERSION_KEY);
    }
    const writer = query
      .selectFrom("schema_meta")
      .select("app_version")
      .where("meta_key", "=", "primary")
      .as("writer");
    if (!tableExists(db, "config_machine_state")) {
      return query
        .selectFrom(writer)
        .selectAll()
        .select((eb) => eb.val(null).as("value_json"));
    }
    const content = query
      .selectFrom("config_machine_state")
      .selectAll()
      .where("state_key", "=", CONTENT_VERSION_KEY)
      .as("content");
    if (!tableExists(db, "schema_meta")) {
      return query.selectFrom(content).selectAll();
    }
    const seed = query.selectNoFrom((eb) => eb.val(1).as("singleton")).as("seed");
    return query
      .selectFrom(seed)
      .leftJoin(content, (join) => join.onTrue())
      .leftJoin(writer, (join) => join.onTrue())
      .selectAll("content")
      .select("writer.app_version");
  });
}
const contentVersionQuery = createSqliteQueryCache((db) => prepareContentVersionQuery(db, false));
const discoveryVersionQuery = createSqliteQueryCache((db) => prepareContentVersionQuery(db, true));

export function readStateSchemaContentVersionRow(db: EngineConnection) {
  return contentVersionQuery(db)().rows[0];
}

/** Read content version and the previous writer together, even without a content marker. */
export function readStateSchemaVersionMetadata(db: EngineConnection) {
  return discoveryVersionQuery(db)().rows[0];
}

export function parseStateSchemaContentVersion(valueJson: string | null | undefined): number {
  if (valueJson === undefined) {
    return 0;
  }
  let contentVersion: unknown;
  try {
    contentVersion = valueJson === null ? null : JSON.parse(valueJson);
  } catch (cause) {
    throw new SqliteSchemaMismatchError(
      `Invalid shared state schema content version in ${CONTENT_VERSION_KEY}.`,
      { cause },
    );
  }
  if (
    typeof contentVersion !== "number" ||
    !Number.isSafeInteger(contentVersion) ||
    contentVersion < 0
  ) {
    throw new SqliteSchemaMismatchError(
      `Invalid shared state schema content version in ${CONTENT_VERSION_KEY}.`,
    );
  }
  return contentVersion;
}
