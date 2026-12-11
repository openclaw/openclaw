// Decides whether a change to the SQLite or PostgreSQL schema raises a store's reader floor.
// The floor rules come from the store owners; this file only compares base and head facts.
import { DatabaseSync } from "node:sqlite";
import { isValidSchemaMinReader } from "../../src/infra/database-engine/schema-floor.ts";
import { parseSqliteTableDefinition } from "../../src/infra/sqlite-schema-contract-assembly.ts";
import {
  collectSqliteSchemaIssues,
  type SqliteSchemaCompatibility,
  type SqliteSchemaIssue,
} from "../../src/infra/sqlite-schema-contract.ts";
import { readSqliteSchemaCatalog } from "./sqlite-schema-catalog.mts";

export type SchemaFamily = "agent" | "state";
export type CompatibilityExports = Readonly<Record<string, SqliteSchemaCompatibility>>;
export type PostgresStep = { version: number; minReader?: number; sql?: string };
export type FloorSide = {
  version: number;
  sql: string;
  agentReaderFloors?: { strict: number; fresh: number };
  stateReaderFloors?: { layout: number; fresh: number };
  /** Floor a fresh PostgreSQL agent store publishes (`agentEngineSchema.minReader`). */
  freshPostgresFloor?: number;
  migrationSchema?: (version: number) => string;
  /** Every exported compatibility object of the family's allowlist modules. */
  compatibility: CompatibilityExports;
  postgresSteps: readonly PostgresStep[];
};
export type FloorInput = {
  base: Record<SchemaFamily, FloorSide>;
  head: Record<SchemaFamily, FloorSide>;
  /** Changed classifier or check inputs not verified as comment-only. */
  changedGuardFiles: readonly string[];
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
  "Keep the shared-state ordinary physical layout and default reader floor unchanged. Add a table that its owner creates on first use, or a nullable column through the startup-additive owner (`CLAW_STARTUP_ADDITIVE_STATE_COLUMN_DEFINITIONS` in `src/state/openclaw-state-db-additive-columns.ts`).";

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

/**
 * Writes PostgreSQL engine metadata, which holds the store floor (`openclaw_schema_meta.min_reader`).
 * PostgreSQL never reads a floor from the agent's own `schema_meta`.
 */
const FLOOR_WRITE =
  /\b(?:INSERT\s+INTO|UPDATE|ALTER\s+TABLE|DELETE\s+FROM|DROP\s+TABLE|TRUNCATE(?:\s+TABLE)?)\s+(?:IF\s+EXISTS\s+)?(?:[\w"]+\.)?"?openclaw_schema_meta\b/iu;

function migrationSchemaOrError(schema: (version: number) => string, version: number): string {
  try {
    return schema(version);
  } catch (error) {
    return `error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * The agent files an additive bump edits, checked by content: the fresh PostgreSQL floor, the
 * PostgreSQL steps already released, and the migration-schema history of released versions.
 */
function evaluateAgentContent(input: FloorInput): string[] {
  const messages: string[] = [];
  const before = input.base.agent;
  const after = input.head.agent;
  const policy = before.agentReaderFloors;
  if (policy) {
    const expected = Math.min(after.version, Math.max(policy.fresh, policy.strict));
    if (after.freshPostgresFloor !== expected) {
      messages.push(
        `schema-reader-floor: a fresh PostgreSQL agent store publishes floor ${after.freshPostgresFloor ?? after.version} (\`agentEngineSchema.minReader\`), not ${expected} from the reader-floor policy. ${LANDING}`,
      );
    }
  }
  const released = new Map(before.postgresSteps.map((step) => [step.version, step]));
  for (const step of after.postgresSteps) {
    // Step SQL runs before the adapter publishes the step floor, so it may not write a floor.
    if (step.sql !== undefined && FLOOR_WRITE.test(step.sql)) {
      messages.push(
        `schema-reader-floor: the PostgreSQL agent migration to schema ${step.version} writes reader-floor metadata in its SQL. Only the migration adapter publishes floors. ${LANDING}`,
      );
    }
    const old = released.get(step.version);
    if (old?.sql !== undefined && step.sql !== undefined && old.sql !== step.sql) {
      messages.push(
        `schema-reader-floor: the released PostgreSQL agent migration to schema ${step.version} changes its SQL. Stores that already took it keep the old result; add a new step instead. ${LANDING}`,
      );
    }
  }
  if (before.migrationSchema && after.migrationSchema) {
    const rewritten: number[] = [];
    // The current version may change additively without a bump; the catalog diff judges that.
    for (let version = 1; version <= Math.min(before.version, after.version - 1); version++) {
      if (
        migrationSchemaOrError(before.migrationSchema, version) !==
        migrationSchemaOrError(after.migrationSchema, version)
      ) {
        rewritten.push(version);
      }
    }
    if (rewritten.length > 0) {
      messages.push(
        `schema-reader-floor: \`getOpenClawAgentMigrationSchema\` changes the SQLite schema of released versions ${rewritten.join(", ")}. Admission and the reader-floor simulation compare stores with these schemas, so they must stay byte for byte; add a branch for the new version only. ${LANDING}`,
      );
    }
    if (migrationSchemaOrError(after.migrationSchema, after.version) !== after.sql) {
      messages.push(
        `schema-reader-floor: \`getOpenClawAgentMigrationSchema(${after.version})\` differs from \`src/state/openclaw-agent-schema.sql\`. The current version must answer the canonical schema. ${LANDING}`,
      );
    }
  }
  return messages;
}

/** One paragraph per floor raise or unchecked floor risk; empty when every store keeps its floor. */
export function evaluateSchemaReaderFloor(input: FloorInput): string[] {
  const messages: string[] = [];
  if (input.changedGuardFiles.length > 0) {
    messages.push(
      `schema-reader-floor: this PR edits the schema classifier or this check (\`${input.changedGuardFiles.join("`, `")}\`). These files decide whether a schema change keeps the old floor of every store, and whether an edit only makes them stricter cannot be decided cheaply, so these edits count as a possible floor raise. ${LANDING}`,
    );
  }
  messages.push(...evaluateAgentContent(input));
  const beforeFloors = input.base.agent.agentReaderFloors;
  const afterFloors = input.head.agent.agentReaderFloors;
  for (const [key, name] of [
    ["strict", "AGENT_STRICT_READER_FLOOR"],
    ["fresh", "AGENT_SCHEMA_READER_FLOOR"],
  ] as const) {
    if (beforeFloors && afterFloors && beforeFloors[key] !== afterFloors[key]) {
      messages.push(
        `schema-reader-floor: ${name} changes from ${beforeFloors[key]} to ${afterFloors[key]}. This changes the per-agent reader-floor contract. ${LANDING}`,
      );
    }
  }
  for (const family of FAMILIES) {
    const store = STORES[family];
    const before = input.base[family];
    const after = input.head[family];
    const beforeSqliteVersion =
      family === "state" ? (before.stateReaderFloors?.layout ?? before.version) : before.version;
    const afterSqliteVersion =
      family === "state" ? (after.stateReaderFloors?.layout ?? after.version) : after.version;
    const beforeSqliteFloor =
      family === "state" ? (before.stateReaderFloors?.fresh ?? before.version) : before.version;
    const afterSqliteFloor =
      family === "state" ? (after.stateReaderFloors?.fresh ?? after.version) : after.version;
    const stateGreenPath = family === "state" ? ` ${STATE_GREEN_PATH}` : "";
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
    if (
      family === "state" &&
      afterSqliteVersion > beforeSqliteVersion &&
      afterSqliteFloor <= beforeSqliteFloor
    ) {
      messages.push(
        `schema-reader-floor: the ${store.sqlite} changes its ordinary physical layout from ${beforeSqliteVersion} to ${afterSqliteVersion} while declaring reader floor ${afterSqliteFloor}. Compatibility with the old layout is unverified. Cause: ${issues.length > 0 ? causes : "the layout version change itself; the tables change additively"}. ${additiveWay(issues)}${stateGreenPath} ${LANDING}`,
      );
    } else if (afterSqliteVersion > beforeSqliteVersion || afterSqliteFloor > beforeSqliteFloor) {
      // Per-agent SQLite keeps the old floor only for a step the classifier accepts.
      if (family === "state" || issues.length > 0) {
        messages.push(
          `schema-reader-floor: the ${store.sqlite} moves from schema ${beforeSqliteVersion} to ${afterSqliteVersion}, and its floor rises from ${beforeSqliteFloor} to ${afterSqliteFloor}, so OpenClaw builds older than schema ${afterSqliteFloor} can no longer open it. Cause: ${issues.length > 0 ? causes : "the version bump itself; the tables change additively"}. ${additiveWay(issues)}${stateGreenPath} ${LANDING}`,
        );
      }
    } else if (issues.length > 0) {
      messages.push(
        `schema-reader-floor: the ${store.sqlite} changes its tables without a version bump, so its floor stays at ${afterSqliteFloor} (old floor ${beforeSqliteFloor}, new floor ${afterSqliteFloor}) while OpenClaw builds at schema ${beforeSqliteFloor} still expect the old tables and refuse or rewrite the store. Cause: ${causes}. ${additiveWay(issues)}${stateGreenPath} ${LANDING}`,
      );
    }
    if (
      family === "state" &&
      (afterSqliteVersion < beforeSqliteVersion || afterSqliteFloor < beforeSqliteFloor)
    ) {
      messages.push(
        `schema-reader-floor: the ${store.sqlite} lowers its ordinary physical layout or default reader floor (layout ${beforeSqliteVersion} to ${afterSqliteVersion}, floor ${beforeSqliteFloor} to ${afterSqliteFloor}). Previously committed stores must retain their higher reader requirements. ${LANDING}`,
      );
    }
    if (
      family === "state" &&
      after.version > before.version &&
      afterSqliteVersion === beforeSqliteVersion &&
      afterSqliteFloor === beforeSqliteFloor
    ) {
      messages.push(
        `schema-reader-floor: the ${store.sqlite} adds support through schema ${after.version} while its ordinary physical layout stays at ${after.stateReaderFloors?.layout ?? after.version} and its default reader floor stays at ${after.stateReaderFloors?.fresh ?? after.version}. An opt-in write can still commit a higher per-store floor, so the new capability requires manual review. ${LANDING}`,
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
    // Each publisher retains max(stored floor, step floor), not just the newest declaration.
    const oldFloor = Math.max(
      ...before.postgresSteps
        .filter((step) => step.version <= before.version)
        .map((step) => step.minReader ?? step.version),
      before.postgresSteps.length === 0 ? before.version : 1,
    );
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
      if (
        family === "agent" &&
        afterFloors &&
        minReader !== undefined &&
        minReader !== afterFloors.strict
      ) {
        messages.push(
          `schema-reader-floor: the ${store.postgres} migration to schema ${version} declares floor ${minReader}, not AGENT_STRICT_READER_FLOOR (${afterFloors.strict}). ${LANDING}`,
        );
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
        reason = `declares floor ${minReader}, but the shared-state store has no check that a step is additive, so that declaration is unverified (old floor ${oldFloor})`;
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
