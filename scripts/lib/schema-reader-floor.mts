// Decides whether a change to the SQLite or PostgreSQL schema raises a store's reader floor.
// The floor rules come from the store owners; this file only compares base and head facts.
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  projectCompatiblePostgresCatalog,
  type PostgresCatalogFact,
} from "../../src/infra/database-engine/postgres-catalog.ts";
import { isValidSchemaMinReader } from "../../src/infra/database-engine/schema-floor.ts";
import { parseSqliteTableDefinition } from "../../src/infra/sqlite-schema-contract-assembly.ts";
import {
  collectSqliteSchemaIssues,
  compareTableDefinitions,
  type SqliteSchemaCompatibility,
  type SqliteSchemaIssue,
} from "../../src/infra/sqlite-schema-contract.ts";
import { readSqliteSchemaCatalog } from "./sqlite-schema-catalog.mts";

export type SchemaFamily = "agent" | "state";
export type CompatibilityExports = Readonly<Record<string, SqliteSchemaCompatibility>>;
export type PostgresStep = { version: number; minReader?: number };
export type FloorSide = {
  version: number;
  sql: string;
  /** Every exported compatibility object of the family's allowlist modules. */
  compatibility: CompatibilityExports;
  postgresSteps: readonly PostgresStep[];
  postgresCatalog: readonly PostgresCatalogFact[];
};
export type FloorInput = {
  base: Record<SchemaFamily, FloorSide>;
  head: Record<SchemaFamily, FloorSide>;
  /** Classifier or check files that exist on the base and differ on the head. */
  changedGuardFiles: readonly string[];
  /** Files under the generated PostgreSQL catalog that differ between base and head. */
  changedPostgresCatalogFiles: readonly string[];
};

const FAMILIES: readonly SchemaFamily[] = ["agent", "state"];
const STORES = {
  agent: {
    sqlite: "per-agent SQLite store",
    postgres: "per-agent PostgreSQL store",
    // The compatibility finishAgentSchemaMigration uses to derive the floor.
    compatibility: "AGENT_SCHEMA_COMPATIBILITY",
  },
  state: {
    sqlite: "shared-state SQLite store",
    postgres: "shared-state PostgreSQL store",
    compatibility: "STATE_RUNTIME_SCHEMA_COMPATIBILITY",
  },
} as const;
const LIST_KEYS = {
  excludedTables: "table",
  allowedMissingTables: "table",
  excludedIndexes: "index",
  allowedMissingIndexes: "index",
  allowedMissingColumns: "column",
} as const;
const LANDING = "If the raise is intended, a maintainer lands this PR by hand.";
const STATE_GREEN_PATH =
  "The shared-state store raises its floor on every version bump, even an additive one, so keep the version and add a table that its owner creates on first use, or a nullable column through the startup-additive owner (`CLAW_STARTUP_ADDITIVE_STATE_COLUMN_DEFINITIONS` in `src/state/openclaw-state-db-additive-columns.ts`).";

type Catalog = {
  db: DatabaseSync;
  tables: Map<string, Map<string, string>>;
  indexes: Set<string>;
};

function openCatalog(sql: string): Catalog {
  const db = new DatabaseSync(":memory:");
  db.exec(sql);
  const tables = new Map<string, Map<string, string>>();
  const indexes = new Set<string>();
  const rows = db.prepare("SELECT type, name, sql FROM sqlite_schema").all() as {
    type: string;
    name: string;
    sql: string | null;
  }[];
  for (const row of rows) {
    if (row.type === "index") {
      indexes.add(row.name.toLowerCase());
    } else if (row.type === "table") {
      // Virtual tables have no ordinary column list; the classifier still compares them.
      const columns = row.sql?.startsWith("CREATE VIRTUAL")
        ? new Map<string, string>()
        : parseSqliteTableDefinition(row.sql, row.name).columns;
      tables.set(row.name, columns);
    }
  }
  return { db, tables, indexes };
}

function describeIssue(issue: SqliteSchemaIssue, base: Catalog, head: Catalog): string {
  const [table = "", column = ""] = issue.objectName.split(".");
  switch (issue.code) {
    case "unexpected-column":
      return `the new column \`${head.tables.get(table)?.get(column) ?? column}\` on table \`${table}\``;
    case "missing-column":
      return `table \`${table}\` loses column \`${column}\``;
    case "missing-table":
      return `table \`${table}\` is removed or renamed`;
    case "column-definition-drift": {
      const after = head.tables.get(table)?.get(column);
      return `column \`${table}.${column}\` changes from \`${base.tables.get(table)?.get(column)}\`${after ? ` to \`${after}\`` : ""}`;
    }
    case "table-constraint-drift":
      return `the keys or constraints of table \`${table}\` change`;
    case "missing-or-drifted-index":
      return `index \`${issue.objectName}\` is removed or changed`;
    case "unexpected-unique-index":
      return `the new unique index \`${issue.objectName}\``;
    default:
      return issue.message;
  }
}

function describeIssues(issues: readonly SqliteSchemaIssue[], base: Catalog, head: Catalog) {
  const shown = issues.slice(0, 3).map((issue) => describeIssue(issue, base, head));
  return `${shown.join("; ")}${issues.length > 3 ? `; and ${issues.length - 3} more` : ""}`;
}

function additiveWay(issues: readonly SqliteSchemaIssue[]): string {
  const column = issues
    .map((issue) => issue.objectName.split(".")[1])
    .find((name) => name !== undefined);
  const nullable = column
    ? `\`${column}\` as a nullable column with no default (for example \`${column} TEXT\`)`
    : "a nullable column with no default";
  return `The additive way: keep every existing table, column, key and index as it is, and add ${nullable} or a new table that its owner creates on first use, with readers that accept its absence; that needs no version bump.`;
}

function hasObject(catalog: Catalog, kind: "table" | "index" | "column", name: string): boolean {
  if (kind === "table") {
    return catalog.tables.has(name);
  }
  if (kind === "index") {
    return catalog.indexes.has(name.toLowerCase());
  }
  const [table = "", column = ""] = name.split(".");
  return catalog.tables.get(table)?.has(column) === true;
}

/** Allowlist entries the head adds for objects the base catalog already has. */
function findAllowlistBypasses(
  base: CompatibilityExports,
  head: CompatibilityExports,
  baseCatalog: Catalog,
): string[] {
  const found: string[] = [];
  for (const [name, after] of Object.entries(head)) {
    const before: SqliteSchemaCompatibility = base[name] ?? {};
    for (const [key, kind] of Object.entries(LIST_KEYS) as [
      keyof typeof LIST_KEYS,
      (typeof LIST_KEYS)[keyof typeof LIST_KEYS],
    ][]) {
      const known = new Set(before[key] ?? []);
      for (const entry of after[key] ?? []) {
        if (!known.has(entry) && hasObject(baseCatalog, kind, entry)) {
          found.push(`\`${name}.${key}\` gains \`${entry}\``);
        }
      }
    }
    for (const [column, definitions] of Object.entries(after.allowedColumnDefinitions ?? {})) {
      const known = new Set(before.allowedColumnDefinitions?.[column] ?? []);
      const added = definitions.filter((definition) => !known.has(definition));
      if (added.length > 0 && hasObject(baseCatalog, "column", column)) {
        found.push(
          `\`${name}.allowedColumnDefinitions\` accepts \`${added.join("`, `")}\` for \`${column}\``,
        );
      }
    }
    if (
      after.allowCompatibleAdditiveColumns === true &&
      before.allowCompatibleAdditiveColumns !== true
    ) {
      found.push(`\`${name}\` turns on \`allowCompatibleAdditiveColumns\``);
    }
  }
  return found;
}

/** Feed generated PostgreSQL facts to the same base-reader definition classifier as SQLite. */
function postgresIssues(
  before: readonly PostgresCatalogFact[],
  after: readonly PostgresCatalogFact[],
  compatibility: SqliteSchemaCompatibility,
): SqliteSchemaIssue[] {
  const projected = new Set(projectCompatiblePostgresCatalog(after, before));
  const definitions = (catalog: readonly PostgresCatalogFact[]) => {
    const tables = new Map<string, { columns: Map<string, string>; constraints: string[] }>();
    for (const fact of catalog) {
      if (!tables.has(fact.table)) {
        tables.set(fact.table, { columns: new Map(), constraints: [] });
      }
      const table = tables.get(fact.table)!;
      if (
        fact.kind === "column" &&
        fact.value &&
        typeof fact.value === "object" &&
        "name" in fact.value
      ) {
        table.columns.set(String(fact.value.name), JSON.stringify(fact.value));
      } else if (fact.kind !== "table") {
        table.constraints.push(JSON.stringify({ kind: fact.kind, value: fact.value }));
      }
    }
    for (const table of tables.values()) {
      table.constraints.sort();
    }
    return tables;
  };
  const expected = definitions(before);
  const actual = definitions(after);
  const additive = new Set(
    after
      .filter((fact) => fact.kind === "column" && !projected.has(fact))
      .map((fact) => JSON.stringify(fact.value)),
  );
  const issues: SqliteSchemaIssue[] = [];
  for (const [name, definition] of expected) {
    if (compatibility.excludedTables?.includes(name)) {
      continue;
    }
    const head = actual.get(name);
    if (!head) {
      if (!compatibility.allowedMissingTables?.includes(name)) {
        issues.push({
          code: "missing-table",
          objectName: name,
          message: `table ${name} is removed or renamed`,
        });
      }
      continue;
    }
    issues.push(
      ...compareTableDefinitions(name, head, definition, compatibility, (column) =>
        additive.has(column),
      ),
    );
  }
  return issues;
}

/** One paragraph per floor raise or unchecked floor risk; empty when every store keeps its floor. */
export function evaluateSchemaReaderFloor(input: FloorInput): string[] {
  const messages: string[] = [];
  if (input.changedGuardFiles.length > 0) {
    messages.push(
      `schema-reader-floor: this PR edits the schema classifier or this check (\`${input.changedGuardFiles.join("`, `")}\`). These files decide whether a schema change keeps the old floor of every store, and whether an edit only makes them stricter cannot be decided cheaply, so every edit counts as a possible floor raise. ${LANDING}`,
    );
  }
  for (const family of FAMILIES) {
    const store = STORES[family];
    const before = input.base[family];
    const after = input.head[family];
    const stateGreenPath = family === "state" ? ` ${STATE_GREEN_PATH}` : "";
    // Follow generatePostgresSchemas' DDL/runtime names, not SQLite catalogs,
    // source-offset port metadata, the shared manifest or portability reports.
    const changedCatalogs = input.changedPostgresCatalogFiles.filter((file) => {
      const name = file.replace(/^src\/state\/postgres-schema\.generated\//, "");
      return family === "agent"
        ? /^agent(?:-.*)?(?:\.postgres\.sql|-runtime\.ts)$/.test(name)
        : /^state(?:-.*)?\.postgres\.sql$/.test(name) ||
            /^fragment-.*\.postgres\.sql$/.test(name) ||
            name === "runtime.ts";
    });
    // Readers at the old floor run the base classifier, so the base allowlists decide.
    const compatibility = before.compatibility[store.compatibility];
    if (!compatibility) {
      throw new Error(`Missing ${store.compatibility} for the ${store.sqlite}.`);
    }
    const baseCatalog = openCatalog(before.sql);
    const headCatalog = openCatalog(after.sql);
    // The base SQL hash need not be in the head's generated catalogs, so pass its own catalog.
    const issues =
      before.sql === after.sql
        ? []
        : collectSqliteSchemaIssues(
            headCatalog.db,
            readSqliteSchemaCatalog(baseCatalog.db),
            compatibility,
          );
    const causes = describeIssues(issues, baseCatalog, headCatalog);
    if (after.version > before.version) {
      // Per-agent SQLite keeps the old floor only for a step the classifier accepts.
      if (family === "state" || issues.length > 0) {
        messages.push(
          `schema-reader-floor: the ${store.sqlite} moves from schema ${before.version} to ${after.version}, and its floor rises from ${before.version} to ${after.version}, so OpenClaw builds older than schema ${after.version} can no longer open it. Cause: ${issues.length > 0 ? causes : "the version bump itself; the tables change additively"}. ${additiveWay(issues)}${stateGreenPath} ${LANDING}`,
        );
      }
    } else if (issues.length > 0) {
      messages.push(
        `schema-reader-floor: the ${store.sqlite} changes its tables without a version bump, so its floor stays at ${before.version} (old floor ${before.version}, new floor ${before.version}) while OpenClaw builds at schema ${before.version} still expect the old tables and refuse or rewrite the store. Cause: ${causes}. ${additiveWay(issues)}${stateGreenPath} ${LANDING}`,
      );
    }
    const bypasses = findAllowlistBypasses(before.compatibility, after.compatibility, baseCatalog);
    if (bypasses.length > 0) {
      messages.push(
        `schema-reader-floor: the ${store.sqlite}'s allowlists change: ${bypasses.join("; ")}. These entries name tables, columns or indexes the store already has, so a removed or changed object would pass as compatible, and builds at the old floor ${before.version} could meet a store they cannot read; the new floor cannot be checked. The additive way: leave the allowlist entries for existing objects as they are, and add new data as a nullable column with no default or a new table that its owner creates on first use.${stateGreenPath} ${LANDING}`,
      );
    }
    const baseFloors = new Map(
      before.postgresSteps.map((step) => [step.version, step.minReader ?? step.version]),
    );
    // The base store's PostgreSQL floor is the one its newest step declares.
    const oldFloor = baseFloors.get(before.version) ?? before.version;
    const pgIssues = postgresIssues(before.postgresCatalog, after.postgresCatalog, compatibility);
    const newStep = after.postgresSteps.findLast((step) => step.version === after.version);
    const newFloor = newStep
      ? (newStep.minReader ?? newStep.version)
      : after.version > before.version
        ? after.version
        : oldFloor;
    const floorMoves = isValidSchemaMinReader(after.version, newFloor) && newFloor > oldFloor;
    const unclassifiedCatalogEdit =
      changedCatalogs.length > 0 &&
      isDeepStrictEqual(before.postgresCatalog, after.postgresCatalog);
    if (!floorMoves && (pgIssues.length > 0 || unclassifiedCatalogEdit)) {
      messages.push(
        `schema-reader-floor: the ${store.postgres} catalog change is not additive or cannot be classified from generated facts (\`${changedCatalogs.join("`, `")}\`); schema ${before.version} -> ${after.version}, reader floor ${oldFloor} -> ${newFloor}. ${pgIssues.map((issue) => `${issue.code}: ${issue.objectName}`).join("; ") || "generated DDL changes without corresponding catalog facts"}. Raise the family's reader floor with an incompatible change, or keep its existing objects and add nullable columns or new tables. ${LANDING}`,
      );
    }
    for (const { version, minReader } of after.postgresSteps) {
      // The migration adapter records a floor below the version; the runtime refuses to read an invalid one.
      if (
        minReader !== undefined &&
        minReader < version &&
        !isValidSchemaMinReader(version, minReader)
      ) {
        messages.push(
          `schema-reader-floor: the ${store.postgres} migration to schema ${version} declares floor ${minReader}, which the runtime rejects (a floor is a whole number from 1 to the step's version), so no build could open a store that took this step. ${LANDING}`,
        );
        continue;
      }
      if (version <= before.version) {
        const old = baseFloors.get(version);
        const floor = minReader ?? version;
        if (old !== undefined && floor > old) {
          messages.push(
            `schema-reader-floor: the ${store.postgres} migration to schema ${version} raises its declared floor from ${old} to ${floor}, so OpenClaw builds older than schema ${floor} can no longer open a store that took this step. Keep the step's \`minReader\` at ${old}. ${LANDING}`,
          );
        }
        continue;
      }
      let reason: string | undefined;
      if (minReader === undefined || minReader >= version) {
        reason = `declares no lower floor (\`minReader\`), so its floor rises from ${oldFloor} to ${version}`;
      } else if (minReader > oldFloor) {
        reason = `declares floor ${minReader}, above the old floor ${oldFloor}, so its floor rises from ${oldFloor} to ${minReader}`;
      } else if (family === "state") {
        reason = `declares floor ${minReader}, but the shared-state store has no check that a step is additive, so its floor counts as ${version} (old floor ${oldFloor})`;
      } else if (issues.length > 0) {
        reason = `declares floor ${minReader}, but the same per-agent SQLite step is not additive (${causes}), so its floor counts as ${version} (old floor ${oldFloor})`;
      }
      if (reason) {
        messages.push(
          `schema-reader-floor: the ${store.postgres} migration to schema ${version} ${reason}. ${additiveWay(issues)}${stateGreenPath} ${LANDING}`,
        );
      }
    }
    baseCatalog.db.close();
    headCatalog.db.close();
  }
  return messages;
}
