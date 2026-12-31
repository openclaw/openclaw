import type { DatabaseSync } from "node:sqlite";
import { captureSqliteNativeRuntimeAdmission } from "./node-sqlite.js";
import { compareValidSemver } from "./semver.js";
import { quoteSqliteIdentifier } from "./sqlite-schema-sql.js";

const OPTIMIZE_ALL_TABLES_SQLITE_VERSION = "3.46.0";
const ROW_ESTIMATE_COUNTS_CHILDREN_SQLITE_VERSION = "3.51.0";
const OPTIMIZE_SIZE_RANGE = 33;
const DEFAULT_TABLE_ROW_LOG_EST = 200;

function runtimeIsAtLeast(minimum: string): boolean {
  const version = captureSqliteNativeRuntimeAdmission()?.version;
  return !version || (compareValidSemver(version, minimum) ?? 0) >= 0;
}

function hasOptimizeAllTables(): boolean {
  return runtimeIsAtLeast(OPTIMIZE_ALL_TABLES_SQLITE_VERSION);
}

export function refreshSqlitePlannerStatistics(database: DatabaseSync): void {
  if (!hasOptimizeAllTables()) {
    database.exec("PRAGMA analysis_limit=1000; ANALYZE main;"); // sqlite-allow-raw -- SQLite-owned planner statistics.
    return;
  }
  database.exec("PRAGMA analysis_limit=1000; PRAGMA optimize=0x10002;"); // sqlite-allow-raw -- SQLite-owned planner statistics.
}

export function refreshSqliteTableStatistics(
  database: DatabaseSync,
  tables: readonly string[],
): void {
  if (tables.length === 0) {
    return;
  }
  const limit = Number(database.prepare("PRAGMA analysis_limit").get()?.analysis_limit); // sqlite-allow-raw: connection-local planner budget
  if (!Number.isSafeInteger(limit) || limit < 0) {
    return;
  }
  const bound = limit === 0 || limit > 1000;
  try {
    if (bound) {
      database.exec("PRAGMA analysis_limit=1000"); // sqlite-allow-raw: bound SQLite analysis
    }
    for (const table of tables) {
      database.exec(`ANALYZE main.${quoteSqliteIdentifier(table)}`); // sqlite-allow-raw: SQLite planner statistics
    }
  } finally {
    if (bound) {
      database.exec(`PRAGMA analysis_limit=${limit}`); // sqlite-allow-raw: restore the prior planner budget
    }
  }
}

function sqliteLogEst(value: number): number {
  const fractions = [0, 2, 3, 5, 6, 7, 8, 9];
  let x = value;
  let y = 40;
  if (x < 8) {
    if (x < 2) {
      return 0;
    }
    while (x < 8) {
      y -= 10;
      x *= 2;
    }
  } else {
    while (x > 255) {
      y += 40;
      x = Math.floor(x / 16);
    }
    while (x > 15) {
      y += 10;
      x = Math.floor(x / 2);
    }
  }
  return fractions[x & 7]! + y - 10;
}

function readTableRowLogEst(database: DatabaseSync, table: string): number {
  const childCount = runtimeIsAtLeast(ROW_ESTIMATE_COUNTS_CHILDREN_SQLITE_VERSION) ? 1 : 0;
  const pages = database // sqlite-allow-raw -- Read-only planner estimate.
    .prepare("SELECT pagetype, ncell FROM dbstat WHERE name = ? AND aggregate = FALSE")
    // SAFETY: dbstat declares pagetype as TEXT and ncell as INTEGER for every row.
    .iterate(table) as Iterable<{ pagetype: string; ncell: number }>;
  let estimate = 1;
  for (const page of pages) {
    if (page.pagetype === "overflow") {
      continue;
    }
    if (page.pagetype === "leaf") {
      estimate *= page.ncell;
      return estimate === 0 ? -1 : sqliteLogEst(estimate);
    }
    estimate *= page.ncell + childCount;
  }
  return -1;
}

export function sqlitePlannerStatisticsNeedRefresh(database: DatabaseSync): boolean {
  if (!hasOptimizeAllTables()) {
    return true;
  }
  const hasStatTable = Boolean(
    database // sqlite-allow-raw -- Read-only catalog inspection.
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sqlite_stat1'")
      .get(),
  );
  const statRows = hasStatTable
    ? (database // sqlite-allow-raw -- Read-only planner statistics inspection.
        .prepare("SELECT tbl, idx, stat FROM sqlite_stat1")
        // SAFETY: sqlite_stat1 has exactly these columns; idx and stat may be NULL.
        .all() as Array<{ tbl: string; idx: string | null; stat: string | null }>)
    : [];
  const tables = database // sqlite-allow-raw -- Read-only catalog inspection.
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND sql NOT LIKE 'CREATE VIRTUAL %'",
    )
    // SAFETY: sqlite_schema.name is TEXT and never NULL for a table row.
    .all() as Array<{ name: string }>;
  for (const { name } of tables) {
    const withoutRowid = Boolean(
      database // sqlite-allow-raw -- Read-only catalog inspection.
        .prepare("SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = ?")
        .get(name)?.wr,
    );
    const indexes = (
      database // sqlite-allow-raw -- Read-only catalog inspection.
        .prepare("SELECT name, origin, partial FROM pragma_index_list(?)")
        // SAFETY: pragma_index_list returns TEXT name/origin and INTEGER partial.
        .all(name) as Array<{ name: string; origin: string; partial: number }>
    ).map((index) => ({
      name: withoutRowid && index.origin === "pk" ? name : index.name,
      partial: index.partial,
    }));
    const rows = statRows.filter((row) => row.tbl === name);
    const size = readTableRowLogEst(database, name);
    const analysisChanges = size >= 0 || rows.length > 0 || !hasStatTable;
    const analyzed = new Set(rows.map((row) => row.idx));
    if (indexes.some((index) => !analyzed.has(index.name))) {
      if (size >= 0) {
        return true;
      }
      continue;
    }
    const recorded = rows.findLast(
      (row) => !indexes.some((index) => index.name === row.idx && index.partial !== 0),
    );
    const recordedRows = Number.parseInt(recorded?.stat ?? "", 10);
    const threshold =
      recorded && Number.isSafeInteger(recordedRows)
        ? sqliteLogEst(recordedRows)
        : DEFAULT_TABLE_ROW_LOG_EST;
    const lower = threshold < OPTIMIZE_SIZE_RANGE ? -1 : threshold - OPTIMIZE_SIZE_RANGE;
    if ((size < lower || size > threshold + OPTIMIZE_SIZE_RANGE) && analysisChanges) {
      return true;
    }
  }
  return false;
}
