import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import type { QueryResult } from "pg";
import { encodeSqliteValue, escapedSqliteText } from "../../snapshot/sqlite-cell-codec.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { decodePostgresRows } from "../postgres-sync/protocol.js";
import { assertSqliteIntegrity } from "../sqlite-integrity.js";
import { admitSqliteSchema, getAdmittedSqliteSchemaFacts } from "../sqlite-schema-facts.js";
import { quoteSqliteIdentifier as quote } from "../sqlite-schema-sql.js";
import { restoreAutoincrementHighWater, withSqliteForeignKeysDisabled } from "../sqlite-strict.js";
import { runSqliteImmediateTransactionSync } from "../sqlite-transaction.js";
import { writeSqliteUserVersion } from "../sqlite-user-version.js";
import { readSqlitePortAllocation } from "./port-allocation-fact.js";
import {
  admitDatabasePortDescriptor,
  DatabasePortDataError,
  type PortDescriptor,
  type PortEndpoint,
  type PortRow,
  type PortTable,
} from "./port-descriptor.js";
import { withPortReferenceSchemaWriter } from "./port-provider.js";
import { createPortTableDigest, PORT_ROW_DIGEST } from "./port-row-digest.js";
import {
  assertPostgresCatalog,
  postgresCatalogQuery,
  readPostgresCatalog,
} from "./postgres-catalog.js";
import {
  refreshPostgresPlannerStatistics,
  type PostgresPlannerStatistics,
} from "./postgres-planner-statistics.js";
import { readPostgresPortCapabilities } from "./postgres-port-capabilities.js";
export {
  admitDatabasePortDescriptor,
  DatabasePortDataError,
  inspectSqlitePortSchema,
  type PortDescriptor,
} from "./port-descriptor.js";

export type PortVerification = {
  digest?: typeof PORT_ROW_DIGEST;
  tables: Record<string, { rows: number; sha256: string }>;
  allocations: Record<string, { value: string; called: boolean }>;
};

export async function migrateDatabasePortSource(
  sourcePath: string,
  descriptor: PortDescriptor,
  sourceVersion: number,
  assertCurrent: () => void,
): Promise<PortVerification> {
  assertCurrent();
  await descriptor.migrateSqliteSource?.(sourcePath, sourceVersion, assertCurrent);
  using db = openNodeSqliteDatabase(sourcePath, { readOnly: true, readBigInts: true });
  const source = { engine: "sqlite" as const, db };
  const { catalog: _catalog, ...verification } = await inspectDatabasePort(source, descriptor);
  return verification;
}
type Endpoint = PortEndpoint;
const copiedTables = (descriptor: PortDescriptor) =>
  descriptor.tables.filter(
    (table) =>
      !descriptor.projections?.some((projection) => projection.tables.includes(table.name)),
  );

const MAX_ROWS = 1000,
  MAX_BYTES = 4 * 1024 * 1024;
const qualified = (endpoint: Endpoint, table: string) =>
  endpoint.engine === "sqlite" ? quote(table) : `${quote(endpoint.namespace)}.${quote(table)}`;
const binding = (value: SQLInputValue) =>
  value instanceof Uint8Array ? Buffer.from(value) : value;

function sqliteStatement(db: DatabaseSync, sql: string) {
  const statement = db.prepare(sql);
  statement.setReadBigInts(true);
  return statement;
}

function checkRow(table: PortTable, row: PortRow): number {
  let bytes = 0;
  for (const { name } of table.columns) {
    const value = row[name];
    if (typeof value === "string" && (value.includes("\0") || !value.isWellFormed())) {
      const key = createHash("sha256")
        .update(JSON.stringify(table.pk.map((k) => encodeSqliteValue(row[k]))))
        .digest("hex");
      throw new DatabasePortDataError(
        `Port refused ${table.name}.${name}: unrepresentable UTF-8 text; key SHA-256 ${key}; byte offset ${Buffer.byteLength(value.slice(0, value.indexOf("\0")))}. Repair through the store owner.`,
      );
    }
    bytes +=
      typeof value === "string"
        ? Buffer.byteLength(value)
        : value instanceof Uint8Array
          ? value.byteLength
          : 8;
  }
  return bytes;
}

function validatePortRow(
  table: PortTable,
  row: PortRow,
  maxRowBytes: number,
  derive: ((row: PortRow) => PortRow) | undefined,
  normalize: boolean,
): number {
  const derived = derive?.(row);
  if (
    !normalize &&
    derived &&
    Object.entries(derived).some(([key, value]) => !isDeepStrictEqual(value, row[key]))
  ) {
    throw new DatabasePortDataError(`Port derived columns differ: ${table.name}`);
  }
  Object.assign(row, derived);
  const size = checkRow(table, row);
  if (size > maxRowBytes) {
    throw new DatabasePortDataError(
      `Port row in ${table.name} needs ${size} bytes; increase maxRowBytes explicitly.`,
    );
  }
  return size;
}

function supportsPostgresStreaming(endpoint: Extract<Endpoint, { engine: "postgres" }>) {
  if ("native" in endpoint.db) {
    return false;
  }
  const parameters: unknown = Object.getOwnPropertyDescriptor(
    endpoint.db,
    "connectionParameters",
  )?.value;
  if (!parameters || typeof parameters !== "object") {
    return false;
  }
  const timeout = Object.getOwnPropertyDescriptor(parameters, "query_timeout");
  const queryTimeout: unknown = timeout?.value;
  return Boolean(timeout && Object.hasOwn(timeout, "value") && !queryTimeout);
}

async function readPostgresTable(
  endpoint: Extract<Endpoint, { engine: "postgres" }>,
  table: PortTable,
  copiedRows: number | null | undefined,
  consume: (row: PortRow) => void,
): Promise<void> {
  const { Query } = await import("pg");
  const keyed = table.pk.length > 0;
  const order = (keyed ? table.pk : table.columns.map(({ name }) => name))
    .map((name) => `${quote(name)}${keyed ? "" : " ASC NULLS FIRST"}`)
    .join(",");
  const columns = table.columns.map(({ name }) => quote(name)).join(",");
  const select = `SELECT ${columns} FROM ${qualified(endpoint, table.name)} ORDER BY ${order}`;
  const cursor =
    copiedRows != null && copiedRows < MAX_ROWS
      ? undefined
      : quote(`port_read_${randomUUID().replaceAll("-", "")}`);
  if (cursor) {
    await endpoint.db.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR ${select}`);
  }
  for (;;) {
    const count = await new Promise<number>((resolve, reject) => {
      let failure: Error | undefined;
      let rows = 0;
      const query = new Query<Record<string, unknown>>({
        text: cursor ? `FETCH FORWARD ${MAX_ROWS} FROM ${cursor}` : `${select} LIMIT ${MAX_ROWS}`,
      });
      query.on("row", (raw, result) => {
        if (failure) {
          return;
        }
        try {
          if (!result) {
            throw new DatabasePortDataError("Port canonical verification failed");
          }
          const decoded = decodePostgresRows({ fields: result.fields, rows: [raw] }, true)[0]!;
          const row: PortRow = {};
          for (const { name } of table.columns) {
            row[name] = decoded[name]!;
          }
          consume(row);
          rows++;
        } catch (error) {
          failure = toErrorObject(error, "Port canonical verification failed");
        }
      });
      query.once("error", (error) => {
        reject(failure ?? toErrorObject(error, "Port canonical verification failed"));
      });
      query.once("end", (result: QueryResult<Record<string, unknown>>) => {
        if (failure) {
          reject(failure);
        } else if (result.rowCount !== rows) {
          reject(new DatabasePortDataError("Port canonical verification failed"));
        } else {
          resolve(rows);
        }
      });
      endpoint.db.query(query);
    });
    if (count < MAX_ROWS) {
      break;
    }
    if (!cursor) {
      throw new DatabasePortDataError("Port canonical verification failed");
    }
  }
  if (cursor) {
    await endpoint.db.query(`CLOSE ${cursor}`);
  }
}

async function* readBatches(
  endpoint: Endpoint,
  table: PortTable,
  maxRowBytes: number,
  derive: ((row: PortRow) => PortRow) | undefined,
  normalize: boolean,
  decode: ((row: PortRow) => PortRow) | undefined,
) {
  const names = table.columns.map((c) => quote(c.name));
  const keyed = table.pk.length > 0;
  const orderColumns = keyed ? table.pk : table.columns.map((column) => column.name);
  const keys = orderColumns
    .map((name) => `${quote(name)}${keyed ? "" : " ASC NULLS FIRST"}`)
    .join(",");
  const sourceOrder =
    endpoint.engine === "sqlite"
      ? orderColumns
          .map((name) => `${quote(table.name)}.${quote(name)}${keyed ? "" : " ASC NULLS FIRST"}`)
          .join(",")
      : keys;
  let offset = 0;
  const rowBytes = table.columns
    .map((c) =>
      ["text", "bytea"].includes(c.type) ? `coalesce(octet_length(${quote(c.name)}),0)` : "8",
    )
    .join("+");
  let cursor: SQLInputValue[] | undefined;
  const limit = Math.min(MAX_ROWS, Math.floor(59999 / table.columns.length));
  for (;;) {
    const params = cursor ?? [];
    const where = cursor
      ? ` WHERE (${keys}) > (${params.map((_, i) => (endpoint.engine === "sqlite" ? "?" : `$${i + 1}`)).join(",")})`
      : "";
    const projection =
      endpoint.engine === "sqlite"
        ? table.columns
            .flatMap(({ name }, i) => [
              `${escapedSqliteText(quote(name))} AS ${quote(name)}`,
              `CASE WHEN typeof(${quote(name)}) = 'text' THEN CAST(${quote(name)} AS BLOB) END AS ${quote(`__port_bytes_${i}`)}`,
            ])
            .join(",")
        : names.join(",");
    const page = `SELECT ${projection} FROM ${qualified(endpoint, table.name)}${where} ORDER BY ${sourceOrder} LIMIT ${limit}${keyed ? "" : ` OFFSET ${offset}`}`;
    const sql =
      endpoint.engine === "sqlite"
        ? page
        : `WITH page AS (${page}), sized AS (
      SELECT page.*, sum(${rowBytes}) OVER (ORDER BY ${keys} ROWS UNBOUNDED PRECEDING) AS __port_size,
      row_number() OVER (ORDER BY ${keys}) AS __port_row FROM page)
      SELECT ${names.join(",")} FROM sized WHERE __port_size <= ${MAX_BYTES} OR __port_row = 1 ORDER BY ${keys}`;
    let rows: Iterable<PortRow>;
    if (endpoint.engine === "sqlite") {
      const statement = sqliteStatement(endpoint.db, sql);
      rows = statement.iterate(...params);
    } else {
      const result = await endpoint.db.query(sql, params.map(binding));
      rows = decodePostgresRows(result, true);
    }
    let count = 0,
      bytes = 0;
    let batch: PortRow[] = [];
    for (const raw of rows) {
      const row: PortRow = {};
      table.columns.forEach(({ name }, i) => {
        let value = raw[name]!;
        if (endpoint.engine === "sqlite" && typeof value === "string") {
          // SAFETY: escapedSqliteText uses json_quote for every SQLite TEXT cell.
          value = JSON.parse(value) as string;
          const original = raw[`__port_bytes_${i}`];
          if (!(original instanceof Uint8Array) || !Buffer.from(value).equals(original)) {
            throw new DatabasePortDataError(`Port refused invalid UTF-8: ${table.name}.${name}`);
          }
        }
        row[name] = value;
      });
      if (endpoint.engine === "sqlite") {
        Object.assign(row, decode?.(row));
      }
      const size = validatePortRow(table, row, maxRowBytes, derive, normalize);
      if (batch.length && bytes + size > MAX_BYTES) {
        yield batch;
        batch = [];
        bytes = 0;
      }
      batch.push(row);
      bytes += size;
      count++;
      if (keyed) {
        cursor = table.pk.map((k) => row[k]!);
      } else {
        offset++;
      }
    }
    if (batch.length) {
      yield batch;
    }
    if (count === 0 || (endpoint.engine === "sqlite" && count < limit)) {
      break;
    }
  }
}

export async function readDatabasePortAllocations(
  endpoint: Endpoint,
  descriptor: PortDescriptor,
): Promise<PortVerification["allocations"]> {
  const result: PortVerification["allocations"] = {};
  for (const table of copiedTables(descriptor)) {
    for (const identity of table.identities) {
      const key = `${table.name}.${identity.column}`;
      if (endpoint.engine === "postgres") {
        const sequence = await endpoint.db.query("SELECT pg_get_serial_sequence($1, $2) AS name", [
          qualified(endpoint, table.name),
          identity.column,
        ]);
        const row = (
          await endpoint.db.query(
            `SELECT last_value::text AS value, is_called AS called FROM ${sequence.rows[0].name}`,
          )
        ).rows[0];
        result[key] = { value: row.value, called: row.called };
      } else {
        result[key] = readSqlitePortAllocation(
          endpoint.db,
          table.name,
          identity.column,
          identity.autoIncrement,
        );
      }
    }
  }
  return result;
}

export function sqlitePortAllocations(
  descriptor: PortDescriptor,
  physical: PortVerification["allocations"],
  source: PortVerification["allocations"],
): PortVerification["allocations"] {
  const expected = { ...source };
  for (const table of copiedTables(descriptor)) {
    for (const identity of table.identities) {
      const key = `${table.name}.${identity.column}`;
      if (
        !identity.autoIncrement ||
        !source[key]!.called ||
        BigInt(physical[key]!.value) > BigInt(source[key]!.value)
      ) {
        expected[key] = physical[key]!;
      }
    }
  }
  return expected;
}

async function restoreAllocations(
  endpoint: Endpoint,
  descriptor: PortDescriptor,
  facts: PortVerification["allocations"],
) {
  for (const table of copiedTables(descriptor)) {
    for (const identity of table.identities) {
      const fact = facts[`${table.name}.${identity.column}`]!;
      if (endpoint.engine === "postgres") {
        await endpoint.db.query("SELECT setval(pg_get_serial_sequence($1, $2), $3::bigint, $4)", [
          qualified(endpoint, table.name),
          identity.column,
          fact.value,
          fact.called,
        ]);
      } else if (identity.autoIncrement && fact.called) {
        restoreAutoincrementHighWater(endpoint.db, table.name, fact.value);
      }
    }
  }
}

async function insertBatch(
  endpoint: Endpoint,
  table: PortTable,
  rows: PortRow[],
  assertCurrent: () => void,
) {
  assertCurrent();
  const columns = table.columns.map((c) => quote(c.name)).join(",");
  if (endpoint.engine === "sqlite") {
    withSqliteForeignKeysDisabled(endpoint.db, () => {
      runSqliteImmediateTransactionSync(endpoint.db, () => {
        const statement = sqliteStatement(
          endpoint.db,
          `INSERT INTO ${quote(table.name)} (${columns}) VALUES (${table.columns.map(() => "?").join(",")})`,
        );
        for (const row of rows) {
          statement.run(...table.columns.map((c) => row[c.name]!));
        }
      });
    });
  } else {
    const values = rows.flatMap((row) => table.columns.map((c) => binding(row[c.name]!)));
    let index = 0;
    const tuples = rows
      .map(() => `(${table.columns.map(() => `$${++index}`).join(",")})`)
      .join(",");
    await endpoint.db.query(
      `INSERT INTO ${qualified(endpoint, table.name)} (${columns}) VALUES ${tuples}`,
      values,
    );
  }
}

async function scan(
  endpoint: Endpoint,
  descriptor: PortDescriptor,
  legacyDigest: boolean,
  maxRowBytes = 128 * 1024 * 1024,
  postgresVerificationRows?: Readonly<Record<string, number | null>>,
  destination?: Endpoint,
  assertCurrent = () => {},
  transformRow?: (table: string, row: PortRow) => PortRow | undefined,
): Promise<Pick<PortVerification, "digest" | "tables">> {
  const tables: PortVerification["tables"] = {};
  for (const table of copiedTables(descriptor)) {
    const digest = createPortTableDigest(table.columns, legacyDigest);
    if (
      endpoint.engine === "postgres" &&
      postgresVerificationRows &&
      supportsPostgresStreaming(endpoint)
    ) {
      await readPostgresTable(endpoint, table, postgresVerificationRows[table.name], (row) => {
        validatePortRow(table, row, maxRowBytes, descriptor.derive?.[table.name], false);
        digest.add(row);
      });
      tables[table.name] = digest.result();
      continue;
    }
    let pending: Promise<void> | undefined;
    const stream = readBatches(
      endpoint,
      table,
      maxRowBytes,
      descriptor.derive?.[table.name],
      Boolean(destination),
      descriptor.decodeSqlite?.[table.name],
    );
    try {
      let next = stream.next();
      for (;;) {
        const { value: batch, done } = await next;
        if (done) {
          break;
        }
        const copied = transformRow
          ? batch.flatMap((row) => {
              const transformed = transformRow(table.name, row);
              return transformed ? [transformed] : [];
            })
          : batch;
        for (const row of copied) {
          digest.add(row);
        }
        await pending;
        if (destination?.engine === "sqlite") {
          next = stream.next();
        }
        if (destination && copied.length) {
          pending = insertBatch(destination, table, copied, assertCurrent);
          void pending.catch(() => {});
        }
        if (destination?.engine !== "sqlite") {
          next = stream.next();
        }
        void next.catch(() => {});
      }
    } finally {
      await Promise.all([pending, stream.return(undefined)]);
    }
    tables[table.name] = digest.result();
  }
  return legacyDigest ? { tables } : { digest: PORT_ROW_DIGEST, tables };
}

async function catalogEvidence(
  endpoint: Extract<Endpoint, { engine: "postgres" }>,
  descriptor: PortDescriptor,
  sourceProjection = false,
) {
  await endpoint.db.query("SELECT set_config('search_path', $1, false)", [
    quote(endpoint.namespace),
  ]);
  const facts = readPostgresCatalog(
    (await endpoint.db.query(postgresCatalogQuery(endpoint.namespace, true))).rows[0].catalog,
  ).filter((f) => f.table !== "openclaw_schema_meta");
  const knownTriggers = [
    ...(descriptor.triggers ?? []),
    ...(descriptor.postgresOnlyTriggers ?? []),
  ];
  if (
    !sourceProjection &&
    facts.some(
      (fact) =>
        (fact.kind === "viewDefinition" &&
          !descriptor.postgresDerivedViews?.includes(fact.table)) ||
        (fact.kind === "triggerDefinition" &&
          !descriptor.postgresDerivedTables?.includes(fact.table) &&
          !knownTriggers.some(
            (trigger) =>
              fact.value !== null &&
              typeof fact.value === "object" &&
              "name" in fact.value &&
              fact.value.name === trigger.name &&
              fact.table === trigger.table,
          )),
    )
  ) {
    throw new DatabasePortDataError(
      "Unknown PostgreSQL trigger or view; complete descriptor coverage required",
    );
  }
  if (!sourceProjection) {
    assertPostgresCatalog(
      facts.filter(
        (f) =>
          !f.kind.endsWith("Definition") && !descriptor.postgresDerivedTables?.includes(f.table),
      ),
      descriptor.expectedCatalog,
    );
  }
  const invalid = await endpoint.db.query(
    `SELECT 1 FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname=$1 AND NOT c.convalidated UNION ALL SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND NOT i.indisvalid`,
    [endpoint.namespace],
  );
  if (invalid.rowCount) {
    throw new DatabasePortDataError("Port catalog has unvalidated constraints or invalid indexes");
  }
  const quotedNamespace = JSON.stringify(quote(endpoint.namespace)).slice(1, -1);
  for (const fact of facts) {
    const value = JSON.stringify(fact.value)
      .replaceAll(`${quotedNamespace}.`, "__port_schema__.")
      .replaceAll(endpoint.namespace, "__port_schema__");
    fact.value = JSON.parse(value) as unknown;
  }
  return facts;
}

const postgresSchemaMetaSql =
  "CREATE TABLE openclaw_schema_meta (store TEXT PRIMARY KEY, version BIGINT NOT NULL, store_id TEXT NOT NULL)";

async function referenceCatalog(
  endpoint: Extract<Endpoint, { engine: "postgres" }>,
  descriptor: PortDescriptor,
  sourcePostData?: (namespace: string) => string,
) {
  return withPortReferenceSchemaWriter(endpoint.db, async (db) => {
    const reference = {
      ...endpoint,
      db,
      namespace: `port_verify_${randomUUID().replaceAll("-", "")}`,
    };
    await db.query("BEGIN");
    try {
      await db.query(
        `CREATE SCHEMA ${quote(reference.namespace)}; SET LOCAL search_path = ${quote(reference.namespace)}`,
      );
      await db.query(
        descriptor.preData +
          "\n;\n" +
          descriptor.postData +
          "\n;\n" +
          postgresSchemaMetaSql +
          "\n;\n" +
          (descriptor.postgresPostData?.(reference.namespace) ?? ""),
      );
      const base = await catalogEvidence(reference, descriptor);
      if (sourcePostData) {
        await db.query(sourcePostData(reference.namespace));
        return { base, source: await catalogEvidence(reference, descriptor, true) };
      }
      return { base, source: undefined };
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

async function assertSourceIdentity(
  source: Extract<Endpoint, { engine: "postgres" }>,
  descriptor: PortDescriptor,
  storeId: string,
) {
  const meta = (
    await source.db.query(
      `SELECT store, version, store_id FROM ${qualified(source, "openclaw_schema_meta")}`,
    )
  ).rows;
  if (
    meta.length !== 1 ||
    meta[0].store !== descriptor.id ||
    meta[0].store_id !== storeId ||
    BigInt(meta[0].version) !== BigInt(descriptor.version)
  ) {
    throw new DatabasePortDataError("Port source identity or schema version differs");
  }
}

export async function inspectDatabasePort(
  source: Endpoint,
  baseDescriptor: PortDescriptor,
  storeId?: string,
  verifyDefinitions = false,
  legacyDigest = false,
) {
  const descriptor = await admitDatabasePortDescriptor(source, baseDescriptor);
  let definitions: Awaited<ReturnType<typeof referenceCatalog>> | undefined;
  if (source.engine === "postgres") {
    await assertSourceIdentity(source, descriptor, storeId ?? "");
    definitions =
      verifyDefinitions || descriptor.postgresSourcePostData
        ? await referenceCatalog(
            source,
            descriptor,
            await descriptor.postgresSourcePostData?.(source),
          )
        : undefined;
    await source.db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  } else {
    source.db.exec("BEGIN");
  }
  try {
    let catalog =
      source.engine === "postgres"
        ? await catalogEvidence(source, descriptor, Boolean(definitions?.source))
        : [];
    if (definitions) {
      assertPostgresCatalog(catalog, definitions.source ?? definitions.base);
      catalog = definitions.base;
    }
    return {
      catalog,
      ...(await scan(source, descriptor, legacyDigest)),
      allocations: await readDatabasePortAllocations(source, descriptor),
    };
  } finally {
    if (source.engine === "postgres") {
      await source.db.query("ROLLBACK");
    } else {
      source.db.exec("ROLLBACK");
    }
  }
}

async function expectedDestinationCatalog(
  source: Endpoint,
  postgres: Extract<Endpoint, { engine: "postgres" }>,
  descriptor: PortDescriptor,
  sameServer: boolean,
) {
  if (source.engine === "sqlite") {
    return (await referenceCatalog(postgres, descriptor)).base;
  }
  const sourcePostData = await descriptor.postgresSourcePostData?.(source);
  const actual = await catalogEvidence(source, descriptor, Boolean(sourcePostData));
  if (sameServer && !sourcePostData) {
    return actual;
  }
  const definitions = await referenceCatalog(postgres, descriptor, sourcePostData);
  assertPostgresCatalog(actual, definitions.source ?? definitions.base);
  return definitions.base;
}

async function copyPostgresTables(
  source: Extract<Endpoint, { engine: "postgres" }>,
  destination: Extract<Endpoint, { engine: "postgres" }>,
  descriptor: PortDescriptor,
  assertCurrent: () => void,
) {
  const rows: Record<string, number | null> = {};
  for (const table of copiedTables(descriptor)) {
    assertCurrent();
    const columns = table.columns.map((c) => quote(c.name)).join(",");
    const result = await destination.db.query(
      `INSERT INTO ${qualified(destination, table.name)} (${columns}) SELECT ${columns} FROM ${qualified(source, table.name)}`,
    );
    rows[table.name] = result.rowCount;
  }
  return rows;
}

export async function materializeDatabasePort(params: {
  source: Endpoint;
  destination: Endpoint;
  descriptor: PortDescriptor;
  storeId: string;
  assertCurrent: () => void;
  maxRowBytes?: number;
  sourceAllocations?: PortVerification["allocations"];
  activeFragments?: readonly string[];
  onPlannerStatistics?: (result: PostgresPlannerStatistics) => void;
  transformRow?: (table: string, row: PortRow) => PortRow | undefined;
  legacyDigest?: boolean;
}): Promise<PortVerification> {
  const { source, destination, assertCurrent, legacyDigest = false } = params;
  const sameServer =
    source.engine === "postgres" &&
    destination.engine === "postgres" &&
    source.db === destination.db &&
    source.namespace !== destination.namespace;
  if (source.engine === destination.engine && !sameServer) {
    throw new DatabasePortDataError("Port endpoints must use different engines");
  }
  const descriptor = await admitDatabasePortDescriptor(
    source,
    params.descriptor,
    params.activeFragments,
  );
  const maxRowBytes = params.maxRowBytes;
  const streamVerification = sameServer && maxRowBytes === undefined;
  const postgres = [source, destination].find(
    (endpoint): endpoint is Extract<Endpoint, { engine: "postgres" }> =>
      endpoint.engine === "postgres",
  )!;
  await readPostgresPortCapabilities(postgres.db, descriptor);
  await postgres.db.query("SET row_security = off");
  if (source.engine === "postgres") {
    await assertSourceIdentity(source, descriptor, params.storeId);
  }
  if (destination.engine === "sqlite") {
    admitSqliteSchema(destination.db);
    const facts = getAdmittedSqliteSchemaFacts(destination.db);
    if (
      !facts ||
      facts.tables.size ||
      facts.views.size ||
      facts.indexes.size ||
      facts.triggers.size
    ) {
      throw new DatabasePortDataError("Port destination must have admitted empty schema facts");
    }
  }
  assertCurrent();
  const expectedCatalog = await expectedDestinationCatalog(
    source,
    postgres,
    descriptor,
    sameServer,
  );
  if (source.engine === "sqlite") {
    source.db.exec("BEGIN");
  } else if (!sameServer) {
    await source.db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  }
  try {
    if (destination.engine === "postgres") {
      await destination.db.query(
        `BEGIN${sameServer ? " ISOLATION LEVEL REPEATABLE READ" : ""}; SET LOCAL synchronous_commit = on; SET LOCAL statement_timeout = '1h'`,
      );
      assertCurrent();
      await destination.db.query(`CREATE SCHEMA ${quote(destination.namespace)}`);
      await destination.db.query(`SET search_path = ${quote(destination.namespace)}`);
      await destination.db.query(descriptor.preData);
    } else {
      withSqliteForeignKeysDisabled(destination.db, () => destination.db.exec(descriptor.sqlite));
      for (const trigger of descriptor.triggers ?? []) {
        destination.db.exec(`DROP TRIGGER ${quote(trigger.name)}`);
      }
    }
    const facts =
      params.sourceAllocations ?? (await readDatabasePortAllocations(source, descriptor));
    const copiedRows = sameServer
      ? await copyPostgresTables(source, destination, descriptor, assertCurrent)
      : undefined;
    const verificationRows = streamVerification ? copiedRows : undefined;
    const copied = sameServer
      ? await scan(source, descriptor, legacyDigest, maxRowBytes, verificationRows)
      : await scan(
          source,
          descriptor,
          legacyDigest,
          maxRowBytes,
          undefined,
          destination,
          assertCurrent,
          params.transformRow,
        );
    assertCurrent();
    await restoreAllocations(destination, descriptor, facts);
    for (const projection of descriptor.projections ?? []) {
      assertCurrent();
      await projection.rebuild(destination);
    }
    const minReader = Math.min(
      descriptor.version,
      (await descriptor.readMinReader?.(source)) ?? descriptor.version,
    );
    if (destination.engine === "postgres") {
      assertCurrent();
      await destination.db.query(descriptor.postData);
      await destination.db.query(postgresSchemaMetaSql);
      if (minReader < descriptor.version) {
        await destination.db.query("ALTER TABLE openclaw_schema_meta ADD COLUMN min_reader BIGINT");
        await destination.db.query("INSERT INTO openclaw_schema_meta VALUES ($1,$2,$3,$4)", [
          descriptor.id,
          descriptor.version,
          params.storeId,
          minReader,
        ]);
      } else {
        await destination.db.query("INSERT INTO openclaw_schema_meta VALUES ($1,$2,$3)", [
          descriptor.id,
          descriptor.version,
          params.storeId,
        ]);
      }
      const postgresPostData = descriptor.postgresPostData?.(destination.namespace);
      if (postgresPostData) {
        await destination.db.query(postgresPostData);
      }
      assertPostgresCatalog(await catalogEvidence(destination, descriptor), expectedCatalog);
    } else {
      for (const trigger of descriptor.triggers ?? []) {
        destination.db.exec(trigger.sql);
      }
      writeSqliteUserVersion(destination.db, descriptor.version);
      if (minReader < descriptor.version) {
        descriptor.writeSqliteMinReader?.(destination.db, minReader);
      }
      assertSqliteIntegrity(destination.db, "Port SQLite destination");
    }
    const verified = {
      ...(await scan(destination, descriptor, legacyDigest, maxRowBytes, verificationRows)),
      allocations: await readDatabasePortAllocations(destination, descriptor),
    };
    const expected =
      destination.engine === "sqlite"
        ? sqlitePortAllocations(descriptor, verified.allocations, facts)
        : facts;
    if (!isDeepStrictEqual(verified, { ...copied, allocations: expected })) {
      throw new DatabasePortDataError("Port canonical verification failed");
    }
    if (destination.engine === "postgres") {
      assertCurrent();
      await destination.db.query("COMMIT");
      const statistics = await refreshPostgresPlannerStatistics(
        destination.db,
        destination.namespace,
      );
      params.onPlannerStatistics?.(statistics);
    }
    return verified;
  } catch (error) {
    if (destination.engine === "postgres") {
      await destination.db.query("ROLLBACK").catch(() => {});
    }
    throw error;
  } finally {
    if (source.engine === "sqlite") {
      source.db.exec("ROLLBACK");
    } else if (!sameServer) {
      await source.db.query("ROLLBACK");
    }
  }
}
