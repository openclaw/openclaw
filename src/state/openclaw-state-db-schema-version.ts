import { getPostgresPhysicalFacts } from "../infra/database-engine/physical-facts.js";
import { isValidSchemaMinReader } from "../infra/database-engine/schema-floor.js";
import {
  createSqliteQueryCache,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { admitSqliteSchema, getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { SqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
import {
  createNewerSqliteSchemaVersionError,
  isSqliteSchemaVersionError,
  readSqliteUserVersion,
  readSqliteWriterAppVersion,
  type SqliteSchemaErrorContext,
} from "../infra/sqlite-user-version.js";
import {
  getStateSchemaVersionAdmission,
  rememberStateSchemaVersionAdmission,
  type StateSchemaVersionFacts,
} from "./openclaw-state-db-admission.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import { normalizeOpenClawStateSchemaReadError } from "./openclaw-state-db-schema-migration-required.js";
import type { DB } from "./openclaw-state-db.generated.js";

// Read-only clients need schema admission without loading updater publication policy.
export const CONTENT_VERSION_KEY = "state.schema.contentVersion";
export class PostgresSchemaAdmissionUnavailableError extends Error {}

export function requireStatePostgresPhysicalFacts(database: EngineConnection) {
  const facts = getPostgresPhysicalFacts(database);
  if (!facts) {
    throw new PostgresSchemaAdmissionUnavailableError(
      "Missing PostgreSQL physical schema admission",
    );
  }
  return facts;
}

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

/** Content and its marker commit together, even while older readers retain their version floor. */
export function readStateSchemaContentVersion(
  db: EngineConnection,
  published?: number,
  readRow: StateSchemaContentVersionRowReader = readStateSchemaContentVersionRow,
  physicalUserVersion?: number,
): number {
  const facts = readStateSchemaVersionFacts(db, readRow, physicalUserVersion);
  return Math.max(published ?? facts.userVersion, facts.contentVersion);
}

/** The content-version row owns SQLite's floor; PostgreSQL owns its engine metadata. */
export function readStateSchemaMinReader(db: EngineConnection): number {
  if (isPostgresSqlConnection(db)) {
    const facts = requireStatePostgresPhysicalFacts(db);
    return facts.minReader;
  }
  const facts = readStateSchemaVersionFacts(db);
  return facts.minReader ?? Math.max(facts.userVersion, facts.contentVersion);
}

function readStateSchemaVersionFacts(
  db: EngineConnection,
  readRow: StateSchemaContentVersionRowReader = readStateSchemaContentVersionRow,
  physicalUserVersion?: number,
): StateSchemaVersionFacts {
  const admitted = getStateSchemaVersionAdmission(db);
  if (admitted) {
    return admitted;
  }
  if (isPostgresSqlConnection(db)) {
    throw new PostgresSchemaAdmissionUnavailableError(
      "Missing PostgreSQL state schema admission; use the matching OpenClaw version or restore the matching PostgreSQL schema and anchor.",
    );
  }
  // A caller's publication floor is not the physical header.
  const version =
    physicalUserVersion ??
    getAdmittedSqliteSchemaFacts(db)?.userVersion ??
    readSqliteUserVersion(db);
  const row = tableExists(db, "config_machine_state") ? readRow(db) : undefined;
  const contentVersion = parseStateSchemaContentVersion(row?.value_json);
  const writerVersion = Math.max(version, contentVersion);
  // Combined feature reads predate floor metadata. Only a newer writer needs the
  // extra projection; ordinary current-version reads keep their single query.
  const storedFloor =
    writerVersion > OPENCLAW_STATE_SCHEMA_VERSION && readRow !== readStateSchemaContentVersionRow
      ? readStateSchemaContentVersionRow(db)?.min_reader
      : row?.min_reader;
  // Port and backup readers preserve SQLite integers as bigint; text is never a floor.
  const minReader =
    typeof storedFloor === "bigint" ? Number(storedFloor) : (storedFloor ?? writerVersion);
  if (typeof minReader !== "number" || !isValidSchemaMinReader(writerVersion, minReader)) {
    throw new SqliteSchemaMismatchError(
      `Invalid shared state min_reader in ${CONTENT_VERSION_KEY}.`,
    );
  }
  const facts = {
    userVersion: version,
    contentVersion,
    ...(storedFloor == null ? {} : { minReader }),
  };
  rememberStateSchemaVersionAdmission(db, facts);
  return facts;
}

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

export type { StateSchemaVersionFacts } from "./openclaw-state-db-admission.js";

/** Check the reader floor before catalog inspection, then share one physical schema capture. */
export function admitStateSchemaFacts(
  database: EngineConnection,
  pathname: string,
  context: SqliteSchemaErrorContext = "runtime",
): void {
  if (isPostgresSqlConnection(database)) {
    requireStatePostgresPhysicalFacts(database);
    return;
  }
  try {
    admitSqliteSchema(database, (userVersion) => {
      if (userVersion > OPENCLAW_STATE_SCHEMA_VERSION) {
        assertSupportedStateSchemaVersion(
          database,
          pathname,
          { userVersion, contentVersion: userVersion },
          undefined,
          context,
        );
      }
    });
  } catch (error) {
    if (isSqliteSchemaVersionError(error)) {
      throw error;
    }
    // An unreadable newer catalog must not become advice to repair it with T.
    let version: number;
    try {
      version = readSqliteUserVersion(database);
    } catch {
      throw normalizeOpenClawStateSchemaReadError(error, pathname);
    }
    if (
      version > OPENCLAW_STATE_SCHEMA_VERSION &&
      (getStateSchemaVersionAdmission(database)?.minReader ?? version) >
        OPENCLAW_STATE_SCHEMA_VERSION
    ) {
      throw createNewerSqliteSchemaVersionError(
        "OpenClaw state database",
        pathname,
        version,
        OPENCLAW_STATE_SCHEMA_VERSION,
        readSqliteWriterAppVersion(database),
        context,
      );
    }
    throw normalizeOpenClawStateSchemaReadError(error, pathname);
  }
}

export function assertSupportedStateSchemaVersion(
  db: EngineConnection,
  pathname: string,
  prepared?: StateSchemaVersionFacts,
  readRow?: StateSchemaContentVersionRowReader,
  context: SqliteSchemaErrorContext = "runtime",
): number {
  let userVersion = prepared?.userVersion;
  try {
    userVersion ??=
      getStateSchemaVersionAdmission(db)?.userVersion ??
      (isPostgresSqlConnection(db)
        ? requireStatePostgresPhysicalFacts(db).version
        : (getAdmittedSqliteSchemaFacts(db)?.userVersion ?? readSqliteUserVersion(db)));
    const facts = readStateSchemaVersionFacts(db, readRow, userVersion);
    const contentVersion = Math.max(userVersion, facts.contentVersion);
    const minReader = facts.minReader ?? contentVersion;
    if (minReader > OPENCLAW_STATE_SCHEMA_VERSION) {
      const error = createNewerSqliteSchemaVersionError(
        "OpenClaw state database",
        pathname,
        contentVersion,
        OPENCLAW_STATE_SCHEMA_VERSION,
        readSqliteWriterAppVersion(db),
        context,
      );
      error.message += ` Minimum reader schema version is ${minReader}.`;
      throw error;
    }
    return userVersion;
  } catch (error) {
    if (
      !isPostgresSqlConnection(db) &&
      !isSqliteSchemaVersionError(error) &&
      userVersion !== undefined &&
      userVersion > OPENCLAW_STATE_SCHEMA_VERSION
    ) {
      throw createNewerSqliteSchemaVersionError(
        "OpenClaw state database",
        pathname,
        userVersion,
        OPENCLAW_STATE_SCHEMA_VERSION,
        readSqliteWriterAppVersion(db),
        context,
      );
    }
    throw normalizeOpenClawStateSchemaReadError(error, pathname);
  }
}
