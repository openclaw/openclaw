import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../../test/helpers/temp-dir.js";
import * as nodeSqlite from "./node-sqlite.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { compareValidSemver } from "./semver.js";
import {
  refreshSqlitePlannerStatistics,
  refreshSqliteTableStatistics,
  sqlitePlannerStatisticsNeedRefresh,
} from "./sqlite-planner-statistics.js";

const tempDirs: string[] = [];
const runtimeVersion = (() => {
  using database = openNodeSqliteDatabase(":memory:");
  return String(database.prepare("SELECT sqlite_version() AS v").get()?.v);
})();
const runtimeAtLeast = (version: string) =>
  (compareValidSemver(runtimeVersion, version) ?? -1) >= 0;
const optimizeAllTables = runtimeAtLeast("3.46.0");

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs(tempDirs);
});

const REFRESH = "PRAGMA analysis_limit=1000; PRAGMA optimize=0x10002;";
const fill = (table: string, from: number, to: number) => `
  WITH RECURSIVE n(v) AS (VALUES(${from}) UNION ALL SELECT v + 1 FROM n WHERE v < ${to})
  INSERT INTO ${table} SELECT v, printf('%0200d', v) FROM n;`;

function sqliteWouldRefresh(pathname: string): boolean {
  const copy = `${pathname}.${Math.random().toString(36).slice(2)}.oracle`;
  fs.copyFileSync(pathname, copy);
  using database = openNodeSqliteDatabase(copy);
  const readStat = () =>
    database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()
      ? JSON.stringify(database.prepare("SELECT * FROM sqlite_stat1").all())
      : "absent";
  const before = readStat();
  const planned = (
    database.prepare("PRAGMA optimize=0x10003").all() as Array<{ optimize: string }>
  ).map(({ optimize }) => /"main"\."(\w+)"$/u.exec(optimize)?.[1]);
  const reanalyzesRows = planned.some(
    (table) => table === undefined || Boolean(database.prepare(`SELECT 1 FROM "${table}"`).get()),
  );
  refreshSqlitePlannerStatistics(database);
  return reanalyzesRows || before !== readStat();
}

function readOnlyAnswer(pathname: string): boolean {
  using database = openNodeSqliteDatabase(pathname, { readOnly: true });
  return sqlitePlannerStatisticsNeedRefresh(database);
}

describe("SQLite planner maintenance", () => {
  it.each([0, 64, 4000])(
    "analyzes only selected tables and restores the previous limit of %i",
    (limit) => {
      using database = openNodeSqliteDatabase(":memory:");
      database.exec(`
        PRAGMA analysis_limit=${limit};
        CREATE TABLE selected(value);
        CREATE TABLE untouched(value);
        INSERT INTO selected VALUES (1), (2);
        INSERT INTO untouched VALUES (1);
      `);
      const readLimit = () => database.prepare("PRAGMA analysis_limit").get()?.analysis_limit;
      refreshSqliteTableStatistics(database, ["selected"]);
      expect(database.prepare("SELECT tbl, stat FROM sqlite_stat1").all()).toEqual([
        { tbl: "selected", stat: "2" },
      ]);
      expect(readLimit()).toBe(limit);
      expect(() => refreshSqliteTableStatistics(database, ["missing"])).toThrow(/no such table/);
      expect(readLimit()).toBe(limit);
    },
  );

  it("refreshes statistics with bounded analysis on the supported SQLite 3.44 line", () => {
    using database = openNodeSqliteDatabase(":memory:");
    const admission = nodeSqlite.captureSqliteNativeRuntimeAdmission();
    assert(admission);
    vi.spyOn(nodeSqlite, "captureSqliteNativeRuntimeAdmission").mockReturnValue({
      ...admission,
      version: "3.44.6",
    });
    database.exec(`
      CREATE TABLE samples (value INTEGER NOT NULL);
      CREATE INDEX samples_value ON samples(value);
      WITH RECURSIVE n(value) AS (VALUES(1) UNION ALL SELECT value + 1 FROM n WHERE value < 32)
      INSERT INTO samples SELECT value FROM n;
      ANALYZE main;
      UPDATE sqlite_stat1 SET stat = '40 1';
      ANALYZE sqlite_schema;
    `);

    refreshSqlitePlannerStatistics(database);

    expect(
      database.prepare("SELECT stat FROM sqlite_stat1 WHERE idx = 'samples_value'").get(),
    ).toEqual({ stat: "32 1" });
    expect(database.prepare("PRAGMA analysis_limit").get()?.analysis_limit).toBe(1000);
    expect(sqlitePlannerStatisticsNeedRefresh(database)).toBe(true);
  });

  it("fills missing statistics, preserves usable estimates, and refreshes stale estimates", () => {
    using database = openNodeSqliteDatabase(":memory:");
    database.exec(`
      CREATE TABLE samples (value INTEGER NOT NULL);
      CREATE INDEX samples_value ON samples(value);
      WITH RECURSIVE n(value) AS (VALUES(1) UNION ALL SELECT value + 1 FROM n WHERE value < 32)
      INSERT INTO samples SELECT value FROM n;
    `);
    const readStatistics = () =>
      database.prepare("SELECT stat FROM sqlite_stat1 WHERE idx = 'samples_value'").get()?.stat;

    refreshSqlitePlannerStatistics(database);
    expect(readStatistics()).toBe("32 1");
    expect(database.prepare("PRAGMA analysis_limit").get()?.analysis_limit).toBe(1000);

    database.exec("UPDATE sqlite_stat1 SET stat = '40 1'; ANALYZE sqlite_schema;");
    refreshSqlitePlannerStatistics(database);
    expect(readStatistics()).toBe("40 1");

    database.exec(`
      WITH RECURSIVE n(value) AS (VALUES(33) UNION ALL SELECT value + 1 FROM n WHERE value < 1024)
      INSERT INTO samples SELECT value FROM n;
    `);
    refreshSqlitePlannerStatistics(database);
    expect(readStatistics()).not.toBe("40 1");
  });

  it.runIf(optimizeAllTables)(
    "answers read-only exactly when optimize would refresh statistics",
    () => {
      const pathname = path.join(makeTempDir(tempDirs, "openclaw-planner-"), "store.sqlite");
      const writer = openNodeSqliteDatabase(pathname);
      const observations: Array<{ step: string; readOnly: boolean; sqlite: boolean }> = [];
      const observe = (step: string, change: string) => {
        writer.exec(change);
        observations.push({
          step,
          readOnly: readOnlyAnswer(pathname),
          sqlite: sqliteWouldRefresh(pathname),
        });
      };
      observe(
        "fresh empty unindexed table",
        "CREATE TABLE blank (id INTEGER PRIMARY KEY, v TEXT);",
      );
      observe(
        "never analyzed",
        `CREATE TABLE samples (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
       CREATE INDEX samples_value ON samples(value);
       CREATE TABLE plain (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
       CREATE TABLE idle (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
       CREATE INDEX idle_value ON idle(value);
       ${fill("samples", 1, 3000)} ${fill("plain", 1, 400)}`,
      );
      observe("refreshed", REFRESH);
      observe("small growth", fill("samples", 3001, 4000));
      observe("tenfold growth", fill("samples", 4001, 60_000));
      observe("refreshed again", REFRESH);
      observe("unindexed growth", fill("plain", 401, 20_000));
      observe("refreshed unindexed", REFRESH);
      observe("leftmost rows deleted", "DELETE FROM samples WHERE id < 57000;");
      observe("refreshed after delete", REFRESH);
      observe("emptied table with statistics", "DELETE FROM plain;");
      observe("refreshed empty", REFRESH);
      observe(
        "differing full-index estimates",
        `CREATE TABLE pair (id INTEGER PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL);
       CREATE INDEX pair_a ON pair(a);
       CREATE INDEX pair_b ON pair(b);
       WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v + 1 FROM n WHERE v < 6000)
       INSERT INTO pair SELECT v, printf('%08d', v), printf('%08d', v) FROM n;
       ${REFRESH}
       UPDATE sqlite_stat1 SET stat = '60000 1' WHERE idx = 'pair_a';
       UPDATE sqlite_stat1 SET stat = '600 1' WHERE idx = 'pair_b';
       ANALYZE sqlite_schema;`,
      );
      observe(
        "analyzed single row deleted",
        `CREATE TABLE single (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
       CREATE INDEX single_value ON single(value);
       INSERT INTO single VALUES (1, 'one');
       ${REFRESH}
       DELETE FROM single;`,
      );
      observe("refreshed after single delete", REFRESH);
      observe(
        "new index on an emptied analyzed table",
        `CREATE TABLE lone (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
       ${fill("lone", 1, 400)}
       ${REFRESH}
       DELETE FROM lone;
       CREATE INDEX lone_value ON lone(value);`,
      );
      observe(
        "small fanout near the threshold",
        `CREATE TABLE fan (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
       CREATE INDEX fan_value ON fan(value);
       WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v + 1 FROM n WHERE v < 220)
       INSERT INTO fan SELECT v, printf('%020d', v) FROM n;
       ${REFRESH}
       UPDATE sqlite_stat1 SET stat = '15 1' WHERE tbl = 'fan';
       ANALYZE sqlite_schema;`,
      );
      writer.close();

      expect(observations.map(({ step, readOnly }) => ({ step, readOnly }))).toEqual(
        observations.map(({ step, sqlite }) => ({ step, readOnly: sqlite })),
      );
      if (runtimeAtLeast("3.51.0")) {
        expect(
          observations.find(({ step }) => step === "small fanout near the threshold"),
        ).toMatchObject({ sqlite: true });
      }
      expect(new Set(observations.map(({ sqlite }) => sqlite))).toEqual(new Set([true, false]));
    },
  );
});
