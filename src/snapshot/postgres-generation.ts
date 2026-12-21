import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Client } from "pg";
import {
  postgresCatalogQuery,
  readPostgresCatalog,
  type PostgresCatalogFact,
} from "../infra/database-engine/postgres-catalog.js";
import { postgresCopyAclDigestSql } from "../infra/database-engine/postgres-copy-acl.js";
import { quoteSqliteIdentifier as quote } from "../infra/sqlite-schema-sql.js";
import { isPostgresUpdateRecoveryMetadata } from "../infra/update-postgres-recovery-metadata.js";

type Anchor = { namespace: string; storeId: string };

const GENERATION_ROW_PREFIX = 256;
type PostgresGenerationLimits = { runRows: number; wholeSortBytes?: number };
const GENERATION_LIMITS: PostgresGenerationLimits = { runRows: 10_000 };
type GenerationRun = { prefix: string; rows: number; keys: string[]; tids: string[] };
type PostgresGeneration = {
  store: string;
  version: number;
  catalog: PostgresCatalogFact[];
  tables: Record<string, { rows: number; sha256: string }>;
  allocations: Record<string, { value: string; called: boolean }>;
};

export async function lockPostgresGeneration(client: Client, namespace: string): Promise<void> {
  const relations = await client.query<{ name: string; kind: string; owner: string }>(
    `SELECT c.relname AS name, c.relkind AS kind, pg_get_userbyid(c.relowner) AS owner
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=$1 AND c.relkind IN ('r','p','m','S') ORDER BY c.relname COLLATE "C"`,
    [namespace],
  );
  const tables = relations.rows.filter(({ kind }) => kind === "r" || kind === "p");
  if (tables.length) {
    await client.query(
      `LOCK TABLE ${tables.map(({ name }) => `${quote(namespace)}.${quote(name)}`).join(",")} IN ACCESS EXCLUSIVE MODE`,
    );
  }
  for (const { name, kind, owner } of relations.rows) {
    if (kind === "S" || kind === "m") {
      await client.query(
        `ALTER ${kind === "S" ? "SEQUENCE" : "MATERIALIZED VIEW"} ${quote(namespace)}.${quote(name)} OWNER TO ${quote(owner)}`,
      );
    }
  }
}

export async function inspectPostgresGeneration(
  client: Client,
  anchor: Anchor,
  limits = GENERATION_LIMITS,
  updateRecovery = false,
  onStateCatalog?: (facts: PostgresCatalogFact[]) => void,
  onStateLeaseRow?: (row: string) => void,
  onAgentLeaseRow?: (row: string) => void,
): Promise<PostgresGeneration> {
  const metadata = await client.query<{
    store: string;
    version: string;
    store_id: string;
    owned: boolean;
    acl: string;
  }>(
    `SELECT m.store, m.version::text AS version, m.store_id,
     n.nspowner=(SELECT oid FROM pg_roles WHERE rolname=current_user) AS owned,
     ${postgresCopyAclDigestSql()} AS acl
     FROM ${quote(anchor.namespace)}.openclaw_schema_meta m
     CROSS JOIN pg_namespace n WHERE n.nspname=$1`,
    [anchor.namespace],
  );
  const row = metadata.rows[0];
  if (
    metadata.rows.length !== 1 ||
    !row?.owned ||
    !/^[a-f0-9]{64}$/u.test(row.acl) ||
    row.store_id !== anchor.storeId ||
    !Number.isSafeInteger(Number(row.version)) ||
    Number(row.version) < 0
  ) {
    throw new Error("PostgreSQL anchor does not match its owned generation metadata");
  }
  await client.query("SELECT set_config('search_path',$1,true)", [quote(anchor.namespace)]);
  const nativeCatalog = readPostgresCatalog(
    JSON.parse(
      (
        await client.query<{ catalog: string }>(
          `SELECT catalog::text FROM (${postgresCatalogQuery(anchor.namespace, true)}) generation`,
        )
      ).rows[0]!.catalog,
    ),
  );
  if (updateRecovery && row.store === "state") {
    onStateCatalog?.(nativeCatalog);
  }
  const catalog = nativeCatalog.filter((fact) => fact.kind !== "functionDefinition");
  catalog.push({ table: "", kind: "copyAcl", value: row.acl });
  const routines = await client.query<{ name: string; definition: string }>(
    `SELECT p.oid::regprocedure::text AS name, pg_get_functiondef(p.oid) AS definition
     FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
     WHERE n.nspname=$1 AND p.prokind IN ('f','p','w')`,
    [anchor.namespace],
  );
  for (const { name, definition } of routines.rows) {
    catalog.push({ table: name, kind: "functionDefinition", value: definition });
  }
  const tables: PostgresGeneration["tables"] = {};
  const relations = await client.query<{ name: string; whole: boolean }>(
    `SELECT c.relname AS name, coalesce(p.remote, false) OR coalesce(p.bytes, pg_table_size(c.oid))
       < coalesce($2::bigint, pg_size_bytes(current_setting('work_mem')) / 4) AS whole
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     LEFT JOIN LATERAL (SELECT sum(pg_table_size(l.relid)) AS bytes, bool_or(r.relkind='f') AS remote
       FROM pg_partition_tree(c.oid) l JOIN pg_class r ON r.oid=l.relid) p ON true
     WHERE n.nspname=$1 AND c.relkind IN ('r','p','m') ORDER BY c.relname COLLATE "C"`,
    [anchor.namespace, limits.wholeSortBytes ?? null],
  );
  for (const { name, whole } of relations.rows) {
    if (updateRecovery && isPostgresUpdateRecoveryMetadata(row.store, name)) {
      continue;
    }
    const hash = createHash("sha256");
    const table = `${quote(anchor.namespace)}.${quote(name)}`;
    const leaseRow =
      row.store !== "state"
        ? undefined
        : name === "state_leases"
          ? onStateLeaseRow
          : name === "agent_database_leases"
            ? onAgentLeaseRow
            : undefined;
    const addRow = (value: string) => {
      hash.update(value).update("\n");
      leaseRow?.(value);
    };
    let rows = 0;
    const stream = async (cursor: string, query: string, values: string[] = []) => {
      let read = 0;
      await client.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR ${query}`, values);
      try {
        for (;;) {
          const batch = await client.query<{ row: string }>(`FETCH FORWARD 128 FROM ${cursor}`);
          for (const record of batch.rows) {
            addRow(record.row);
            read++;
          }
          if (batch.rows.length < 128) {
            break;
          }
        }
      } finally {
        await client.query(`CLOSE ${cursor}`);
      }
      rows += read;
      return read;
    };
    if (whole) {
      await stream(
        "openclaw_generation_rows",
        `SELECT row_to_json(t)::text AS row FROM ${table} t ORDER BY row_to_json(t)::text COLLATE "C"`,
      );
      tables[name] = { rows, sha256: hash.digest("hex") };
      continue;
    }
    let keys: string[] = [];
    let tids: string[] = [];
    let run: GenerationRun | undefined;
    const hashRuns = async () => {
      if (!keys.length) {
        return;
      }
      const read = await client.query<{ row: string }>(
        `SELECT s.value AS row FROM (SELECT row_to_json(t)::text COLLATE "C" AS value FROM ${table} t
         WHERE t.ctid = ANY($1::tid[]) AND t.tableoid::int8::text || ':' || t.ctid::text = ANY($2::text[])) s
         ORDER BY s.value`,
        [tids, keys],
      );
      if (read.rows.length !== keys.length) {
        throw new Error("PostgreSQL generation changed during inspection");
      }
      for (const record of read.rows) {
        addRow(record.row);
        rows++;
      }
      keys = [];
      tids = [];
    };
    const closeRun = async (closed: GenerationRun) => {
      if (closed.rows <= limits.runRows) {
        keys = keys.concat(closed.keys);
        tids = tids.concat(closed.tids);
        if (keys.length >= 128) {
          await hashRuns();
        }
        return;
      }
      await hashRuns();
      const read = await stream(
        "openclaw_generation_run",
        `SELECT row_to_json(t)::text AS row FROM ${table} t
         WHERE left(row_to_json(t)::text, ${GENERATION_ROW_PREFIX}) COLLATE "C" = $1
         ORDER BY row_to_json(t)::text COLLATE "C"`,
        [closed.prefix],
      );
      if (read !== closed.rows) {
        throw new Error("PostgreSQL generation changed during inspection");
      }
    };
    await client.query(
      `DECLARE openclaw_generation_rows NO SCROLL CURSOR FOR SELECT t.tableoid::int8::text || ':' || t.ctid::text AS key,
       t.ctid::text AS tid, left(row_to_json(t)::text, ${GENERATION_ROW_PREFIX}) COLLATE "C" AS prefix FROM ${table} t ORDER BY prefix`,
    );
    try {
      for (;;) {
        const batch = await client.query<{ key: string; tid: string; prefix: string }>(
          "FETCH FORWARD 128 FROM openclaw_generation_rows",
        );
        for (const record of batch.rows) {
          if (run?.prefix !== record.prefix) {
            if (run) {
              await closeRun(run);
            }
            run = { prefix: record.prefix, rows: 0, keys: [], tids: [] };
          }
          if (++run.rows <= limits.runRows) {
            run.keys.push(record.key);
            run.tids.push(record.tid);
          } else if (run.keys.length) {
            run.keys = [];
            run.tids = [];
          }
        }
        if (batch.rows.length < 128) {
          break;
        }
      }
      if (run) {
        await closeRun(run);
      }
      await hashRuns();
    } finally {
      await client.query("CLOSE openclaw_generation_rows");
    }
    tables[name] = { rows, sha256: hash.digest("hex") };
  }
  const sequences = await client.query<{
    name: string;
    start: string;
    increment: string;
    minimum: string;
    maximum: string;
    cache: string;
    cycle: boolean;
  }>(
    `SELECT c.relname AS name, s.seqstart::text AS start, s.seqincrement::text AS increment,
     s.seqmin::text AS minimum, s.seqmax::text AS maximum, s.seqcache::text AS cache, s.seqcycle AS cycle
     FROM pg_sequence s JOIN pg_class c ON c.oid=s.seqrelid JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=$1 ORDER BY c.relname COLLATE "C"`,
    [anchor.namespace],
  );
  const allocations: PostgresGeneration["allocations"] = {};
  for (const { name, ...definition } of sequences.rows) {
    catalog.push({ table: name, kind: "sequenceDefinition", value: definition });
    const allocation = await client.query<{ value: string; called: boolean }>(
      `SELECT last_value::text AS value, is_called AS called FROM ${quote(anchor.namespace)}.${quote(name)}`,
    );
    allocations[name] = allocation.rows[0]!;
  }
  catalog.sort((a, b) => {
    const left = JSON.stringify(a),
      right = JSON.stringify(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return { store: row.store, version: Number(row.version), catalog, tables, allocations };
}

export function fingerprintPostgresGeneration(
  anchor: Anchor,
  generation: PostgresGeneration,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        engine: "postgres",
        namespace: anchor.namespace,
        storeId: anchor.storeId,
        ...generation,
      }),
    )
    .digest("hex");
}

export async function readPostgresConnectionIdentity(client: Client): Promise<string> {
  const result = await client.query<{
    oid: string;
    name: string;
    address: string | null;
    port: number | null;
  }>(
    "SELECT oid::text AS oid, datname AS name, inet_server_addr()::text AS address, inet_server_port() AS port FROM pg_database WHERE datname = current_database()",
  );
  if (result.rows.length !== 1 || !result.rows[0]?.oid || !result.rows[0].name) {
    throw new Error("Cannot establish the PostgreSQL capture database identity");
  }
  return createHash("sha256")
    .update(JSON.stringify({ host: client.host, port: client.port, database: result.rows[0] }))
    .digest("hex");
}

function localRegclass(value: string, namespace: string): string | undefined {
  const identifier = /"(?:[^"]|"")*"|[A-Za-z_\u0080-\u{10FFFF}][A-Za-z_0-9$\u0080-\u{10FFFF}]*/gu;
  const names: string[] = [];
  let offset = 0;
  let token: RegExpExecArray | null;
  while ((token = identifier.exec(value)) !== null) {
    if (value.slice(offset, token.index).trim() !== (names.length ? "." : "")) {
      return undefined;
    }
    names.push(
      token[0].startsWith('"')
        ? token[0].slice(1, -1).replaceAll('""', '"')
        : token[0].replace(/[A-Z]/gu, (letter) => letter.toLowerCase()),
    );
    offset = identifier.lastIndex;
  }
  if (value.slice(offset).trim()) {
    return undefined;
  }
  if (names.length === 1) {
    return names[0];
  }
  return names.length === 2 && names[0] === namespace ? names[1] : undefined;
}

function normalizeUpdateSql(value: string, namespace: string): unknown {
  const parts: Array<string | { namespace: true } | { localRegclass: string }> = [];
  let offset = 0;
  const tokens =
    /[eE]'(?:''|\\[\s\S]|[^'\\])*'|'(?:''|[^'])*'|"(?:[^"]|"")*"|(\$(?:[A-Za-z_\u0080-\u{10FFFF}][A-Za-z_0-9\u0080-\u{10FFFF}]*)?\$)[\s\S]*?\1|--[^\n]*|\/\*|[A-Za-z_\u0080-\u{10FFFF}][A-Za-z_0-9$\u0080-\u{10FFFF}]*/gu;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(value)) !== null) {
    if (match[0] === "/*") {
      let depth = 1;
      let end = tokens.lastIndex;
      while (depth > 0 && end < value.length) {
        if (value.startsWith("/*", end)) {
          depth++;
          end += 2;
        } else if (value.startsWith("*/", end)) {
          depth--;
          end += 2;
        } else {
          end++;
        }
      }
      tokens.lastIndex = end;
      continue;
    }
    if (
      match[0].startsWith("'") &&
      /^\s*::\s*(?:(?:pg_catalog|"pg_catalog")\s*\.\s*)?(?:regclass|"regclass")(?![A-Za-z_0-9$\u0080-\u{10FFFF}])/iu.test(
        value.slice(tokens.lastIndex),
      )
    ) {
      const relation = localRegclass(match[0].slice(1, -1).replaceAll("''", "'"), namespace);
      if (relation !== undefined) {
        parts.push(value.slice(offset, match.index), { localRegclass: relation });
        offset = tokens.lastIndex;
        continue;
      }
    }
    if (
      (match[0] === namespace || match[0] === quote(namespace)) &&
      /^\s*\./u.test(value.slice(match.index + match[0].length))
    ) {
      parts.push(value.slice(offset, match.index), { namespace: true });
      offset = match.index + match[0].length;
    }
  }
  parts.push(value.slice(offset));
  return parts;
}

function normalizeUpdateCatalog(fact: PostgresCatalogFact, namespace: string): unknown {
  if (fact.kind === "functionDefinition" || fact.kind === "viewDefinition") {
    return {
      ...fact,
      table:
        fact.kind === "functionDefinition" ? normalizeUpdateSql(fact.table, namespace) : fact.table,
      value:
        typeof fact.value === "string" ? normalizeUpdateSql(fact.value, namespace) : fact.value,
    };
  }
  const fields: Readonly<Record<string, readonly string[]>> = {
    column: ["type", "default"],
    columnDefinition: ["default", "collation"],
    constraintDefinition: ["definition"],
    indexDefinition: ["definition"],
    triggerDefinition: ["definition", "function"],
  };
  if (fact.value === null || typeof fact.value !== "object" || Array.isArray(fact.value)) {
    return fact;
  }
  return {
    ...fact,
    value: Object.fromEntries(
      Object.entries(fact.value)
        .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, value]) => [
          key,
          typeof value === "string" && fields[fact.kind]?.includes(key)
            ? normalizeUpdateSql(value, namespace)
            : fact.kind === "textSearchDefinition" && key === "namespace" && value === namespace
              ? { namespace: true }
              : value,
        ]),
    ),
  };
}

export async function projectNativeStatePortMetadata(
  client: Client,
  anchor: Anchor,
  generation: PostgresGeneration,
  nativeCatalog: PostgresCatalogFact[],
): Promise<PostgresGeneration> {
  const table = "openclaw_schema_meta";
  const cache = new Map([
    ["fingerprint", "text"],
    ["ddl_hash", "text"],
    ["server_major", "bigint"],
  ]);
  const cols = nativeCatalog
    .filter((f) => f.table === table && f.kind === "column")
    .map((f) => f.value)
    .filter(isRecord)
    .toSorted((a, b) => Number(a.position) - Number(b.position));
  const projected = ["store", "version", "store_id"];
  const names = cols.map((c) => c.name);
  if (names.at(-1) === "min_reader") {
    projected.push("min_reader");
  }
  if (
    !isDeepStrictEqual(names, [
      "store",
      "version",
      "store_id",
      ...cache.keys(),
      ...projected.slice(3),
    ])
  ) {
    return generation;
  }
  for (const [name, type] of cache) {
    const column = cols.find((c) => c.name === name);
    if (
      column?.type !== type ||
      column.nullable !== true ||
      column.identity !== false ||
      column.default !== null
    ) {
      return generation;
    }
    const definitions = nativeCatalog.filter(
      (f) =>
        f.table === table &&
        f.kind === "columnDefinition" &&
        isRecord(f.value) &&
        f.value.name === name,
    );
    if (
      definitions.length !== 1 ||
      !isDeepStrictEqual(definitions[0]?.value, {
        name,
        default: null,
        generated: "",
        identity: "",
        collation: type === "text" ? '"default"' : "-",
      })
    ) {
      return generation;
    }
  }
  const { stateEngineSchema } = await import("../state/openclaw-state-db-engine.js");
  if (
    generation.store !== stateEngineSchema.id ||
    generation.version !== stateEngineSchema.version
  ) {
    return generation;
  }
  const { postgresSchemaFingerprint, postgresSchemaHash } =
    await import("../infra/database-engine/postgres-schema.js");
  const rows = await client.query<{
    row: string;
    fingerprint: string;
    ddl_hash: string;
    current_major: boolean;
  }>(
    `SELECT row_to_json(port)::text AS row, m.fingerprint, m.ddl_hash,
     m.server_major = current_setting('server_version_num')::int / 10000 AS current_major
     FROM ${quote(anchor.namespace)}.${quote(table)} m
     CROSS JOIN LATERAL (SELECT ${projected.map((name) => "m." + quote(name)).join(",")}) port`,
  );
  const row = rows.rows[0];
  if (
    rows.rows.length !== 1 ||
    !row?.current_major ||
    row.fingerprint !== postgresSchemaFingerprint(nativeCatalog) ||
    row.ddl_hash !== postgresSchemaHash(stateEngineSchema, nativeCatalog)
  ) {
    return generation;
  }
  const catalog = generation.catalog.flatMap((fact) => {
    if (
      fact.table !== table ||
      !isRecord(fact.value) ||
      (fact.kind !== "column" && fact.kind !== "columnDefinition")
    ) {
      return [fact];
    }
    if (typeof fact.value.name === "string" && cache.has(fact.value.name)) {
      return [];
    }
    if (fact.kind === "column" && fact.value.name === "min_reader") {
      return [{ ...fact, value: { ...fact.value, position: 4 } }];
    }
    return [fact];
  });
  return {
    ...generation,
    catalog,
    tables: {
      ...generation.tables,
      [table]: { rows: 1, sha256: createHash("sha256").update(row.row).update("\n").digest("hex") },
    },
  };
}

export function fingerprintPostgresUpdateContents(
  anchor: Anchor,
  generation: PostgresGeneration,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        storeId: anchor.storeId,
        store: generation.store,
        version: generation.version,
        catalog: generation.catalog
          .map((fact) => JSON.stringify(normalizeUpdateCatalog(fact, anchor.namespace)))
          .toSorted(),
        tables: generation.tables,
        allocations: generation.allocations,
      }),
    )
    .digest("hex");
}
