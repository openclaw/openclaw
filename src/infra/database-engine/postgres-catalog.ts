import { isDeepStrictEqual } from "node:util";

export type PostgresCatalogFact = { table: string; kind: string; value: unknown };

export function hasPostgresCatalogColumn(
  catalog: readonly PostgresCatalogFact[],
  table: string,
  column: string,
): boolean {
  return catalog.some(
    (fact) =>
      fact.table === table &&
      fact.kind === "column" &&
      fact.value !== null &&
      typeof fact.value === "object" &&
      "name" in fact.value &&
      fact.value.name === column,
  );
}

type PostgresCatalogSource = {
  schema: string;
  tables: readonly {
    name: string;
    columns: readonly {
      name: string;
      type: string;
      nullable: boolean;
      identity: boolean;
      default: string | null;
    }[];
    pk: readonly string[];
    unique: readonly (readonly string[])[];
    foreignKeys: readonly {
      columns: string[];
      target: string;
      targetColumns: string[];
      onUpdate: string;
      onDelete: string;
      deferred: boolean;
      deferrable: boolean;
    }[];
    indexes: number;
  }[];
  objects: readonly { table: string; kind: string; sql: string | null; category?: string }[];
};

export type PostgresCatalogTable = PostgresCatalogSource["tables"][number] & { checks: number };

export function postgresCatalogTables(data: PostgresCatalogSource): PostgresCatalogTable[] {
  const state = data.schema.endsWith("_state");
  return data.tables.map((table) => {
    const objects = data.objects.filter((item) => item.table === table.name);
    return {
      ...table,
      indexes: state
        ? objects.filter((item) => item.kind === "index" && item.category !== "pendingPromotion")
            .length + (table.columns.some((column) => column.identity) ? 1 : 0)
        : table.indexes,
      checks: objects.filter((item) => item.kind === "check" && (state || item.sql)).length,
    };
  });
}

export function postgresCatalogFacts(
  tables: readonly PostgresCatalogTable[],
): PostgresCatalogFact[] {
  const expected: PostgresCatalogFact[] = [];
  const add = (table: string, kind: string, value: unknown) =>
    expected.push({ table, kind, value });
  for (const table of tables) {
    add(table.name, "table", null);
    table.columns.forEach((column, position) =>
      add(table.name, "column", { ...column, position: position + 1 }),
    );
    if (table.pk.length) {
      add(table.name, "primaryKey", table.pk);
    }
    table.unique.forEach((key) => add(table.name, "unique", key));
    table.foreignKeys.forEach((key) => add(table.name, "foreignKey", key));
    add(table.name, "indexes", table.indexes);
    add(table.name, "checks", table.checks);
  }
  return expected;
}

export function expectedPostgresCatalog(data: PostgresCatalogSource): PostgresCatalogFact[] {
  return postgresCatalogFacts(postgresCatalogTables(data));
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).toSorted(([a], [b]) => a.localeCompare(b, "en")))
      : item,
  );
}

export function projectCompatiblePostgresCatalog(
  actual: readonly PostgresCatalogFact[],
  expected: readonly PostgresCatalogFact[],
): readonly PostgresCatalogFact[] {
  const tables = new Set(
    expected.filter((fact) => fact.kind === "table").map((fact) => fact.table),
  );
  const installedTables = new Set(
    actual.filter((fact) => fact.kind === "table").map((fact) => fact.table),
  );
  const columns = new Set<string>();
  for (const fact of expected) {
    const column = fact.value;
    if (
      fact.kind === "column" &&
      column !== null &&
      typeof column === "object" &&
      "name" in column &&
      typeof column.name === "string"
    ) {
      columns.add(`${fact.table}.${column.name}`);
    }
  }
  return actual.filter((fact) => {
    if (installedTables.has(fact.table) && !tables.has(fact.table)) {
      return false;
    }
    if (fact.kind !== "column" && fact.kind !== "columnDefinition") {
      return true;
    }
    const column = fact.value;
    if (
      column === null ||
      typeof column !== "object" ||
      !("name" in column) ||
      typeof column.name !== "string" ||
      columns.has(`${fact.table}.${column.name}`)
    ) {
      return true;
    }
    if (fact.kind === "column") {
      return (
        !("nullable" in column) ||
        column.nullable !== true ||
        !("identity" in column) ||
        column.identity !== false ||
        !("default" in column) ||
        column.default !== null
      );
    }
    return (
      ("domain" in column && column.domain === true) ||
      !("generated" in column) ||
      column.generated !== "" ||
      !("identity" in column) ||
      column.identity !== "" ||
      !("default" in column) ||
      column.default !== null
    );
  });
}

export function assertPostgresCatalog(
  actual: readonly PostgresCatalogFact[],
  expected: readonly PostgresCatalogFact[],
  options?: { allowAdditive?: boolean },
): void {
  const comparable = options?.allowAdditive
    ? projectCompatiblePostgresCatalog(actual, expected)
    : actual;
  if (
    !isDeepStrictEqual(comparable.map(canonical).toSorted(), expected.map(canonical).toSorted())
  ) {
    throw new Error(
      "PostgreSQL catalog differs from its generated contract; use the matching OpenClaw version or restore the matching PostgreSQL schema and anchor.",
    );
  }
}

export function readPostgresCatalog(value: unknown): PostgresCatalogFact[] {
  if (
    !Array.isArray(value) ||
    !value.every(
      (item): item is PostgresCatalogFact =>
        item !== null &&
        typeof item === "object" &&
        typeof item.table === "string" &&
        typeof item.kind === "string" &&
        "value" in item,
    )
  ) {
    throw new Error("PostgreSQL did not return catalog facts");
  }
  return value;
}

export function postgresCatalogQuery(namespace: string, includeDefinitions = false): string {
  const literal = `'${namespace.replaceAll("'", "''")}'`;
  const columns = (relation: string, keys: string) =>
    `(SELECT jsonb_agg(a.attname ORDER BY k.ordinality) FROM unnest(${keys}) WITH ORDINALITY k(num, ordinality) JOIN pg_catalog.pg_attribute a ON a.attrelid = ${relation} AND a.attnum = k.num)`;
  const action = (field: string) =>
    `CASE ${field} WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT' WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' END`;
  return `WITH relations AS (
    SELECT c.oid, c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${literal} AND c.relkind IN ('r', 'p')
  ), attributes AS (
    SELECT r.relname, a.attname, a.atttypid, a.atttypmod, a.attnotnull,
      a.attidentity, a.attnum, a.attgenerated, a.attcollation,
      EXISTS (SELECT 1 FROM pg_catalog.pg_type t WHERE t.oid = a.atttypid AND t.typtype = 'd') AS domain_type,
      pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_expression
    FROM relations r JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = r.oid AND d.adnum = a.attnum
    WHERE a.attnum > 0 AND NOT a.attisdropped
  ), facts AS (
    SELECT r.relname AS "table", 'table' AS kind, 'null'::jsonb AS value FROM relations r
    UNION ALL SELECT a.relname, 'column', jsonb_build_object(
      'name', a.attname, 'type', pg_catalog.format_type(a.atttypid, a.atttypmod),
      'nullable', NOT a.attnotnull, 'identity', a.attidentity = 'd', 'position', a.attnum,
      'default', regexp_replace(a.default_expression, '::(text|bigint|double precision)$', ''))
      FROM attributes a
    UNION ALL SELECT r.relname, CASE c.contype WHEN 'p' THEN 'primaryKey' ELSE 'unique' END,
      ${columns("r.oid", "c.conkey")} FROM relations r JOIN pg_catalog.pg_constraint c ON c.conrelid = r.oid WHERE c.contype IN ('p', 'u')
    UNION ALL SELECT r.relname, 'foreignKey', jsonb_build_object(
      'columns', ${columns("r.oid", "c.conkey")}, 'target', target.relname,
      'targetColumns', ${columns("c.confrelid", "c.confkey")},
      'onUpdate', ${action("c.confupdtype")}, 'onDelete', ${action("c.confdeltype")},
      'deferrable', c.condeferrable, 'deferred', c.condeferred)
      FROM relations r JOIN pg_catalog.pg_constraint c ON c.conrelid = r.oid
      JOIN pg_catalog.pg_class target ON target.oid = c.confrelid WHERE c.contype = 'f'
    UNION ALL SELECT r.relname, 'indexes', to_jsonb((SELECT count(*) FROM pg_catalog.pg_index i WHERE i.indrelid = r.oid)) FROM relations r
    UNION ALL SELECT r.relname, 'checks', to_jsonb((SELECT count(*) FROM pg_catalog.pg_constraint c WHERE c.conrelid = r.oid AND c.contype = 'c')) FROM relations r
    ${
      includeDefinitions
        ? `UNION ALL SELECT r.relname, 'constraintDefinition', jsonb_build_object('name', c.conname, 'definition', pg_catalog.pg_get_constraintdef(c.oid)) FROM relations r JOIN pg_catalog.pg_constraint c ON c.conrelid = r.oid
    UNION ALL SELECT r.relname, 'indexDefinition', jsonb_build_object('name', c.relname, 'definition', pg_catalog.pg_get_indexdef(i.indexrelid), 'valid', i.indisvalid) FROM relations r JOIN pg_catalog.pg_index i ON i.indrelid = r.oid JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    UNION ALL SELECT a.relname, 'columnDefinition', jsonb_build_object('name', a.attname, 'default', a.default_expression, 'generated', a.attgenerated, 'identity', a.attidentity, 'collation', a.attcollation::regcollation::text) || CASE WHEN a.domain_type THEN jsonb_build_object('domain', true) ELSE '{}'::jsonb END FROM attributes a
    UNION ALL SELECT r.relname, 'triggerDefinition', jsonb_build_object('name', t.tgname, 'definition', pg_catalog.pg_get_triggerdef(t.oid), 'enabled', t.tgenabled, 'function', pg_catalog.pg_get_functiondef(t.tgfoid)) FROM relations r JOIN pg_catalog.pg_trigger t ON t.tgrelid = r.oid WHERE NOT t.tgisinternal
    UNION ALL SELECT c.relname, 'viewDefinition', to_jsonb(pg_catalog.pg_get_viewdef(c.oid)) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${literal} AND c.relkind IN ('v', 'm')
    UNION ALL SELECT c.cfgname, 'textSearchDefinition', jsonb_build_object('token', m.maptokentype, 'order', m.mapseqno, 'dictionary', d.dictname, 'namespace', dn.nspname)
      FROM pg_catalog.pg_ts_config c JOIN pg_catalog.pg_namespace n ON n.oid = c.cfgnamespace
      JOIN pg_catalog.pg_ts_config_map m ON m.mapcfg = c.oid JOIN pg_catalog.pg_ts_dict d ON d.oid = m.mapdict
      JOIN pg_catalog.pg_namespace dn ON dn.oid = d.dictnamespace WHERE n.nspname = ${literal} AND c.cfgname = 'openclaw_simple_unaccent'
    UNION ALL SELECT p.proname, 'functionDefinition', to_jsonb(pg_catalog.pg_get_functiondef(p.oid)) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ${literal} AND p.proname = 'openclaw_vector' AND p.prokind = 'f'`
        : ""
    }
  ) SELECT coalesce(jsonb_agg(facts), '[]'::jsonb) AS catalog FROM facts`;
}
