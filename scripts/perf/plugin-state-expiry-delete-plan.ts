// node --import ./scripts/tsx.mjs scripts/perf/plugin-state-expiry-delete-plan.ts
// node --import ./scripts/tsx.mjs scripts/perf/plugin-state-expiry-delete-plan.ts --sqlite3 /path/to/sqlite3 --rows 50000
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync, StatementSync, type SQLInputValue } from "node:sqlite";
import { parseArgs } from "node:util";
import {
  deleteExpiredPluginStateEntries,
  getPluginStateKysely,
  isRetainedPluginStateNamespace,
  PLUGIN_STATE_EXPIRY_BATCH_ROWS,
} from "../../src/plugin-state/plugin-state-store.kernel.js";

const { values } = parseArgs({
  options: {
    rows: { type: "string", default: "50000" },
    sqlite3: { type: "string" },
  },
});
const rows = Number(values.rows);
if (!Number.isSafeInteger(rows) || rows <= 0) {
  throw new Error("--rows must be a positive integer");
}

const scope = { pluginId: "plugin1", namespace: "ns1" };
const now = 100;
const productionSchema = readFileSync(
  new URL("../../src/state/openclaw-state-schema.sql", import.meta.url),
  "utf8",
);

// The written scope holds only live/future rows; one expired row in an unrelated namespace
// fires the global expiry probe, so the scoped DELETE still runs.
function seedSql(count: number): string {
  // One recursive CTE avoids per-row inserts at large --rows.
  return `INSERT INTO plugin_state_entries VALUES ('plugin1','ns1','live','{}',1,NULL);
INSERT INTO plugin_state_entries VALUES ('plugin1','ns1','future','{}',1,9000);
INSERT INTO plugin_state_entries VALUES ('unrelated','any','dead','{}',1,5);
WITH RECURSIVE gen(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM gen WHERE i<${count})
INSERT INTO plugin_state_entries SELECT 'plugin'||(i%50),'ns'||(i%9),'k'||i,'{}',i,NULL FROM gen;`;
}

function literalized(sql: string, params: readonly unknown[]): string {
  let index = 0;
  return sql.replace(/\?/gu, () => {
    const value = params[index++];
    if (typeof value === "number" || typeof value === "bigint") {
      return String(value);
    }
    if (value === null || value === undefined) {
      return "NULL";
    }
    if (value instanceof Uint8Array) {
      return `X'${Buffer.from(value).toString("hex")}'`;
    }
    if (typeof value === "string") {
      return `'${value.replaceAll("'", "''")}'`;
    }
    throw new Error(`Cannot inline binding of type ${typeof value}`);
  });
}

// Patching the statement methods keeps the captured SQL tied to the kernel: a revert to the
// tuple form shows up here instead of being masked by a copied clause.
function captureEmittedDelete(ddlAndSeed: string): { sql: string; params: readonly unknown[] } {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(ddlAndSeed);
    let captured: { sql: string; params: readonly unknown[] } | undefined;
    const methods = ["all", "get", "run", "iterate"] as const;
    const originals = methods.map((method) => {
      const original = StatementSync.prototype[method];
      StatementSync.prototype[method] = function (this: StatementSync, ...args: unknown[]) {
        const sql = this.sourceSQL;
        if (/delete\s+from\s+"?plugin_state_entries"?/iu.test(sql)) {
          captured = { sql, params: args as SQLInputValue[] };
        }
        return original.apply(this, args as never);
      } as (typeof StatementSync.prototype)[typeof method];
      return { method, original };
    });
    try {
      deleteExpiredPluginStateEntries(db, now, scope);
    } finally {
      for (const { method, original } of originals) {
        StatementSync.prototype[method] = original;
      }
    }
    if (!captured) {
      throw new Error("The cleanup owner emitted no DELETE against plugin_state_entries");
    }
    return captured;
  } finally {
    db.close();
  }
}

// The previous tuple-IN form, rebuilt only as a baseline for the comparison.
function previousTupleForm(): { sql: string; params: readonly unknown[] } {
  const db = new DatabaseSync(":memory:");
  try {
    const kysely = getPluginStateKysely(db);
    const compiled = kysely
      .deleteFrom("plugin_state_entries")
      .where((expression) =>
        expression(
          expression.refTuple("plugin_id", "namespace", "entry_key"),
          "in",
          kysely
            .selectFrom("plugin_state_entries")
            .where("expires_at", "is not", null)
            .where("expires_at", "<=", now)
            .where("plugin_id", "=", scope.pluginId)
            .where("namespace", "=", scope.namespace)
            .select(["plugin_id", "namespace", "entry_key"])
            .limit(PLUGIN_STATE_EXPIRY_BATCH_ROWS)
            .$asTuple("plugin_id", "namespace", "entry_key"),
        ),
      )
      .returning(["plugin_id", "namespace", "entry_key"])
      .compile();
    return { sql: compiled.sql, params: compiled.parameters };
  } finally {
    db.close();
  }
}

function planFor(sql: string, ddlAndSeed: string): string {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(ddlAndSeed);
    const details = db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((row) => (typeof row.detail === "string" ? row.detail : String(row.detail)));
    return details.join("\n");
  } finally {
    db.close();
  }
}

function sqliteCliStats(binary: string, sql: string, ddlAndSeed: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "plugin-state-expiry-"));
  try {
    const dbPath = path.join(dir, "state.sqlite");
    const out = execFileSync(binary, [dbPath], {
      input: `.bail on\n${ddlAndSeed}\n.stats on\n${sql};\n`,
      encoding: "utf8",
    });
    const interesting = out
      .split("\n")
      .filter((line) => /Fullscan Steps|VM-steps|Sort Operations|Run Time/iu.test(line));
    return interesting.length > 0 ? interesting.join("\n") : out.trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (isRetainedPluginStateNamespace(scope.namespace)) {
  throw new Error("The written scope must not be a retained namespace");
}

const ddlAndSeed = `${productionSchema}\n${seedSql(rows)}\n`;
const emitted = captureEmittedDelete(ddlAndSeed);
const previous = previousTupleForm();
const engine = (() => {
  const db = new DatabaseSync(":memory:");
  const version = (db.prepare("select sqlite_version() as v").get() as { v: string } | undefined)
    ?.v;
  db.close();
  return version;
})();

console.log(`node:sqlite engine: ${engine} (bundled with ${process.version})`);
console.log(`rows seeded: ${rows} (written scope plugin1/ns1 has no expired rows)`);
for (const [label, statement] of [
  ["previous (tuple IN, rebuilt baseline)", previous],
  ["current (captured from deleteExpiredPluginStateEntries)", emitted],
] as const) {
  const sql = literalized(statement.sql, statement.params);
  console.log(`\n=== ${label} ===\n${sql}`);
  console.log("plan:");
  console.log(planFor(sql, ddlAndSeed));
  if (values.sqlite3) {
    console.log(`sqlite3 ${values.sqlite3} operation counts:`);
    console.log(sqliteCliStats(values.sqlite3, sql, ddlAndSeed));
  }
}
