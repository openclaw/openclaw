import { createHash, randomUUID } from "node:crypto";
import type { PostgresSqlConnection } from "../sql-connection.js";
import {
  getSqliteDatabaseAdmission,
  invalidateLocalSqliteSchemaAdmissions,
  publishSqliteDatabaseAdmission,
  publishSqliteDatabaseSchemaChange,
  type SqliteDatabaseFactKey,
} from "../sqlite-database-admission.js";
import { stageSqliteTransactionState } from "../sqlite-post-commit.js";
import type { PostgresAddedColumn, StoreSchema } from "./contract.js";
import type { PostgresCapabilities } from "./physical-facts-contract.js";
import {
  hasPostgresCatalogColumn,
  postgresCatalogQuery,
  projectCompatiblePostgresCatalog,
  readPostgresCatalog,
  type PostgresCatalogFact,
} from "./postgres-catalog.js";
import { postgresSearchSql } from "./postgres-search-schema.js";
import { isValidSchemaMinReader } from "./schema-floor.js";

export type { PostgresCapabilities } from "./physical-facts-contract.js";

export function postgresStoreNamespace(
  schemaPrefix: string,
  store: string,
  storeId: string,
): string {
  return `${schemaPrefix}_${store}_${storeId.replaceAll("-", "").slice(0, 16)}`;
}

export const postgresSchemaMetadataSql = `CREATE TABLE openclaw_schema_meta (
  store TEXT PRIMARY KEY, version BIGINT NOT NULL, store_id TEXT NOT NULL,
  fingerprint TEXT, ddl_hash TEXT, server_major BIGINT)`;
const recovery =
  "Use a compatible OpenClaw binary or restore the matching PostgreSQL schema and anchor; do not edit schema metadata.";
const canonicalNamespace = "openclaw_schema";
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const capabilities = new WeakMap<PostgresSqlConnection, PostgresCapabilities>();
const admittedSchemaKey: SqliteDatabaseFactKey<StoreSchema> = {
  name: "database.postgres.schema",
  schemaDependent: true,
};
export const getAdmittedPostgresSchema = (db: PostgresSqlConnection) =>
  getSqliteDatabaseAdmission(db, admittedSchemaKey);
export const retainPostgresSchema = (db: PostgresSqlConnection, schema: StoreSchema) => {
  const { postgresMigrations: _migrations, ...definition } = schema;
  publishSqliteDatabaseAdmission(db, admittedSchemaKey, definition);
};

export function admitPostgresCapabilities(db: PostgresSqlConnection): PostgresCapabilities {
  const retained = capabilities.get(db);
  if (retained) {
    return retained;
  }
  const row = db
    .prepare(
      "SELECT current_setting('server_version_num')::int AS version, current_setting('server_encoding') AS server_encoding, current_setting('client_encoding') AS client_encoding",
    )
    .get();
  if (
    !row ||
    typeof row.version !== "number" ||
    row.version < 160000 ||
    row.server_encoding !== "UTF8" ||
    row.client_encoding !== "UTF8"
  ) {
    throw new Error(
      "PostgreSQL requires version 16 or newer and UTF8 server/client encoding; upgrade the server or port to a UTF8 database and set client_encoding=UTF8.",
    );
  }
  const facts: PostgresCapabilities = {
    serverMajor: Math.floor(row.version / 10000),
    serverEncoding: "UTF8",
    clientEncoding: "UTF8",
  };
  capabilities.set(db, facts);
  return facts;
}

export function readPostgresSchema(db: PostgresSqlConnection, namespace: string, store: string) {
  const row = db.query(
    `WITH captured AS (${postgresCatalogQuery(namespace, true)})
    SELECT catalog::text, to_jsonb(meta)::text AS metadata FROM captured
    CROSS JOIN ${quote(namespace)}.openclaw_schema_meta meta WHERE meta.store = ?`,
    [store],
  ).rows[0];
  if (!row || typeof row.catalog !== "string" || typeof row.metadata !== "string") {
    throw new Error(`Missing PostgreSQL catalog or metadata. ${recovery}`);
  }
  const metadata: {
    version: number;
    min_reader?: number | null;
    store_id: string;
    fingerprint?: string;
    ddl_hash?: string;
    server_major?: number;
    search_extensions?: string;
  } = JSON.parse(row.metadata);
  const minReader = metadata.min_reader ?? metadata.version;
  if (!isValidSchemaMinReader(metadata.version, minReader)) {
    throw new Error(`Invalid PostgreSQL schema version or minimum reader. ${recovery}`);
  }
  return { catalog: readPostgresCatalog(JSON.parse(row.catalog)), metadata, minReader };
}

export function withPostgresSearchExtensions(
  schema: StoreSchema,
  snapshot: ReturnType<typeof readPostgresSchema>,
): StoreSchema {
  return { ...schema, searchExtensions: JSON.parse(snapshot.metadata.search_extensions ?? "{}") };
}

function postgresSchemaFingerprint(
  catalog: readonly PostgresCatalogFact[],
  scratch?: { from: string; to: string },
): string {
  const text = catalog
    .filter((fact) => fact.table !== "openclaw_schema_meta")
    .map((fact) => JSON.stringify(fact))
    .toSorted()
    .join("\n");
  if (!scratch) {
    return hash(text);
  }
  const from = JSON.stringify(scratch.from).slice(1, -1);
  const quotedFrom = JSON.stringify(quote(scratch.from)).slice(1, -1);
  const to = JSON.stringify(scratch.to).slice(1, -1);
  return hash(text.replaceAll(`${quotedFrom}.`, `${from}.`).replaceAll(from, to));
}

export function postgresSchemaSql(
  schema: StoreSchema,
  namespace: string,
  catalog?: readonly PostgresCatalogFact[],
): string {
  const tables = new Set(
    catalog?.filter((fact) => fact.kind === "table").map((fact) => fact.table),
  );
  const active =
    schema.postgresFragments?.filter((fragment) =>
      catalog
        ? fragment.tables.some((table) => tables.has(table))
        : fragment.activation === "version-additive",
    ) ?? [];
  const ordered = new Map<string, string>();
  const add = (fragment: (typeof active)[number]) => {
    if (ordered.has(fragment.id)) {
      return;
    }
    for (const id of fragment.dependencies) {
      const dependency = schema.postgresFragments?.find((item) => item.id === id);
      if (!dependency) {
        throw new Error(`Missing PostgreSQL fragment dependency ${id}`);
      }
      add(dependency);
    }
    ordered.set(fragment.id, fragment.sql);
  };
  active.forEach(add);
  const search = [schema.search, ...Object.values(schema.searchExtensions ?? {})].filter(
    (item) => item !== undefined,
  );
  const shared = { text: false, vector: false };
  const searchSql = search.map((definition) => {
    const ddl = postgresSearchSql(
      definition,
      namespace,
      shared,
      schema.postgresVectorDecoderVersion,
      schema.postgresVectorSearchVersion,
      schema.postgresTextSearchVersion,
      schema.id === "agent" && definition === schema.search ? schema.version : undefined,
    );
    shared.text ||= Object.keys(definition.text ?? {}).length > 0;
    shared.vector ||=
      definition.mode !== "keyword-only" && Object.keys(definition.vector ?? {}).length > 0;
    return `;\n${ddl}`;
  });
  const optional = schema.postgresWithoutOptionalColumn;
  const eager =
    optional && catalog && !hasPostgresCatalogColumn(catalog, optional.table, optional.column)
      ? optional.sql
      : schema.postgres;
  const sql = [eager ?? "", ...ordered.values(), ...searchSql].join("\n");
  return absentPostgresColumns(schema, catalog).reduce(withoutPostgresColumn, sql);
}

/** Added columns that an existing table of this store does not have yet. */
export function absentPostgresColumns(
  schema: StoreSchema,
  catalog: readonly PostgresCatalogFact[] | undefined,
): PostgresAddedColumn[] {
  return (schema.postgresAddedColumns ?? []).filter(
    ({ table, column }) =>
      catalog?.some((fact) => fact.kind === "table" && fact.table === table) === true &&
      !hasPostgresCatalogColumn(catalog, table, column),
  );
}

function withoutPostgresColumn(sql: string, added: PostgresAddedColumn): string {
  const table = sql.indexOf(`CREATE TABLE ${quote(added.table)} (`);
  const line = `\n  ${quote(added.column)} ${added.type},`;
  const at = table < 0 ? -1 : sql.indexOf(line, table);
  if (at < 0 || at > sql.indexOf("\n);", table)) {
    throw new Error(`PostgreSQL DDL does not declare ${added.table}.${added.column}`);
  }
  return sql.slice(0, at) + sql.slice(at + line.length);
}

/**
 * Adds columns that joined the current schema version after a store was created. The store
 * must first verify without them, so the new seal cannot adopt unrelated drift.
 */
export function addMissingPostgresColumns(
  db: PostgresSqlConnection,
  namespace: string,
  schema: StoreSchema,
): void {
  // One row per column, so an ordinary open still reads the whole catalog only once.
  const pending = schema.postgresAddedColumns?.some(({ table, column }) => {
    const relation = `${quote(namespace)}.${quote(table)}`;
    // sqlite-allow-raw: PostgreSQL column presence under the owner's writer transaction.
    const missing = db.prepare(
      `SELECT 1 FROM (SELECT to_regclass(?) AS relation) target
        WHERE relation IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
          WHERE attrelid = relation AND attname = ? AND NOT attisdropped)`,
    );
    return missing.get(relation, column) !== undefined;
  });
  if (!pending) {
    return;
  }
  const before = readPostgresSchema(db, namespace, schema.id);
  const missing = absentPostgresColumns(schema, before.catalog);
  const current = withPostgresSearchExtensions(schema, before);
  verifyPostgresSchema(db, namespace, current, before, true);
  invalidateLocalSqliteSchemaAdmissions(db);
  stageSqliteTransactionState(db, {
    commit: () => publishSqliteDatabaseSchemaChange(db),
    invalidate: () => publishSqliteDatabaseSchemaChange(db),
  });
  for (const { table, column, type } of missing) {
    db.exec(`ALTER TABLE ${quote(namespace)}.${quote(table)} ADD COLUMN ${quote(column)} ${type}`);
  }
  verifyAndRecordPostgresSchema(db, namespace, current);
}

export function postgresSchemaHash(
  schema: StoreSchema,
  catalog: readonly PostgresCatalogFact[],
): string {
  return hash(postgresSchemaSql(schema, canonicalNamespace, catalog));
}

export function recordPostgresSchema(
  db: PostgresSqlConnection,
  namespace: string,
  schema: StoreSchema,
  snapshot?: ReturnType<typeof readPostgresSchema>,
): string {
  if (!db.isTransaction) {
    throw new Error("PostgreSQL schema publication requires the owner's writer transaction");
  }
  const captured = snapshot ?? readPostgresSchema(db, namespace, schema.id);
  const schemaHash = postgresSchemaHash(schema, captured.catalog);
  db.prepare(
    "UPDATE openclaw_schema_meta SET fingerprint = ?, ddl_hash = ?, server_major = ? WHERE store = ?",
  ).run(
    postgresSchemaFingerprint(captured.catalog),
    schemaHash,
    admitPostgresCapabilities(db).serverMajor,
    schema.id,
  );
  return schemaHash;
}

export function verifyPostgresSchema(
  db: PostgresSqlConnection,
  namespace: string,
  schema: StoreSchema,
  snapshot: ReturnType<typeof readPostgresSchema>,
  preserveSeal = false,
  requireSeal = false,
): string | undefined {
  const fingerprint = postgresSchemaFingerprint(snapshot.catalog);
  const schemaHash = postgresSchemaHash(schema, snapshot.catalog);
  const { metadata } = snapshot;
  const newer = metadata.version > schema.version;
  const major = admitPostgresCapabilities(db).serverMajor;
  if (
    metadata.server_major === major &&
    metadata.fingerprint &&
    metadata.fingerprint !== fingerprint
  ) {
    throw new Error(`PostgreSQL schema drift detected. ${recovery}`);
  }
  if (metadata.server_major === major && metadata.fingerprint && metadata.ddl_hash === schemaHash) {
    return schemaHash;
  }
  if (newer) {
    if (metadata.server_major !== major || !metadata.fingerprint || !metadata.ddl_hash) {
      throw new Error(
        `Compatible newer PostgreSQL schema requires a matching installed schema seal. ${recovery}`,
      );
    }
    return metadata.ddl_hash;
  }
  if (requireSeal) {
    throw new Error(`Read-only PostgreSQL admission requires a matching schema seal. ${recovery}`);
  }
  if (preserveSeal) {
    db.runTransaction(() => verifyPostgresSchemaDefinition(db, namespace, schema, snapshot));
    return undefined;
  }
  verifyAndRecordPostgresSchema(db, namespace, schema, snapshot);
  return schemaHash;
}

function verifyPostgresSchemaDefinition(
  db: PostgresSqlConnection,
  namespace: string,
  schema: StoreSchema,
  snapshot: ReturnType<typeof readPostgresSchema>,
): void {
  const scratch = `openclaw_check_${randomUUID().replaceAll("-", "")}`;
  db.exec(`CREATE SCHEMA ${quote(scratch)}`);
  try {
    db.exec(`SET LOCAL search_path TO ${quote(scratch)}`);
    db.exec(postgresSchemaSql(schema, scratch, snapshot.catalog));
    const row = db.query(
      `SELECT catalog::text FROM (${postgresCatalogQuery(scratch, true)}) captured`,
    ).rows[0];
    const expected = readPostgresCatalog(JSON.parse(String(row?.catalog)));
    if (
      postgresSchemaFingerprint(expected, { from: scratch, to: namespace }) !==
      postgresSchemaFingerprint(projectCompatiblePostgresCatalog(snapshot.catalog, expected), {
        from: namespace,
        to: namespace,
      })
    ) {
      throw new Error(`PostgreSQL schema drift detected against generated DDL. ${recovery}`);
    }
  } finally {
    db.exec(`SET LOCAL search_path TO ${quote(namespace)}`);
    db.exec(`DROP SCHEMA ${quote(scratch)} CASCADE`);
  }
}

export function verifyAndRecordPostgresSchema(
  db: PostgresSqlConnection,
  namespace: string,
  schema: StoreSchema,
  snapshot = readPostgresSchema(db, namespace, schema.id),
): ReturnType<typeof readPostgresSchema> {
  db.runTransaction(() => {
    verifyPostgresSchemaDefinition(db, namespace, schema, snapshot);
    if (!snapshot.metadata.ddl_hash) {
      db.exec(
        "ALTER TABLE openclaw_schema_meta ADD COLUMN IF NOT EXISTS fingerprint TEXT, ADD COLUMN IF NOT EXISTS ddl_hash TEXT, ADD COLUMN IF NOT EXISTS server_major BIGINT",
      );
    }
    recordPostgresSchema(db, namespace, schema, snapshot);
  });
  return snapshot;
}
