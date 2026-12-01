// The native writer records which watched rows a write actually changed, deletions included.
// A write it cannot account for completely is reported as unknown and invalidates every row.
import type { DatabaseSync } from "node:sqlite";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { placementGrantWatchedRows } from "../state/openclaw-state-row-watch.js";
import { sqliteRowRevisionSlot } from "./sqlite-database-generation.js";
import type { NativeSqlite } from "./sqlite-native-observer.js";
import type { SqliteTransactionControl } from "./sqlite-schema-mutation.js";
import type { SqliteSchemaFacts } from "./sqlite-schema-scope.js";
import { renderSqliteTempTriggers } from "./sqlite-temp-generation-schema.js";

const ROW_CHANGED = "openclaw_watched_row_changed";

const state = resolveGlobalSingleton(Symbol.for("openclaw.sqliteRowWatch"), () => ({
  coverage: new WeakMap<DatabaseSync, "ready" | "schema-pending" | "unavailable">(),
  writes: new WeakMap<DatabaseSync, { rows: Set<number>; maySpanTransactions: boolean } | null>(),
}));

const rowTriggers = placementGrantWatchedRows.flatMap(({ table, key, columns }) =>
  (["INSERT", "UPDATE", "DELETE"] as const).map((operation) => {
    const name = `openclaw_watch_${table}_${operation.toLowerCase()}`;
    const changed =
      operation === "UPDATE"
        ? `WHEN ${[key, ...columns].map((column) => `OLD.${column} IS NOT NEW.${column}`).join(" OR ")}`
        : "";
    const sources =
      operation === "UPDATE" ? ["OLD", "NEW"] : [operation === "DELETE" ? "OLD" : "NEW"];
    return {
      name,
      definition: `TRIGGER ${name} AFTER ${operation} ON main.${table} ${changed} BEGIN
          ${sources.map((source) => `SELECT ${ROW_CHANGED}('${table}', ${source}.${key});`).join(" ")}
        END`,
    };
  }),
);

const createTriggers = renderSqliteTempTriggers(rowTriggers, new Set());
const replaceTriggers = renderSqliteTempTriggers(
  rowTriggers,
  new Set(rowTriggers.map(({ name }) => name)),
);

/** Install or restore tracking on an admitted shared-state writer. */
export function installSqliteRowWatch(
  database: DatabaseSync,
  native: NativeSqlite,
  readSchema: (database: DatabaseSync) => SqliteSchemaFacts | undefined,
): void {
  const registered = state.coverage.has(database);
  if (registered) {
    state.coverage.set(database, "unavailable");
  }
  try {
    const tables = readSchema(database)?.tables;
    if (!tables || !placementGrantWatchedRows.every(({ table }) => tables.has(table))) {
      return;
    }
    if (!registered) {
      database.function(ROW_CHANGED, (table, key) => {
        state.writes.get(database)?.rows.add(sqliteRowRevisionSlot(String(table), String(key)));
        return null;
      });
      state.coverage.set(database, "unavailable");
    }
    // sqlite-allow-raw -- Install only this connection's TEMP triggers at schema admission.
    native.DatabaseSync.prototype.exec.call(
      database,
      registered ? replaceTriggers : createTriggers,
    );
    state.coverage.set(database, "ready");
  } catch {
    // The main schema is already committed. Unobserved writes invalidate all row receipts.
  }
}

/** Only a settled local schema change can require another trigger installation. */
export function hasPendingSqliteRowWatchSchema(database: DatabaseSync): boolean {
  return state.coverage.get(database) === "schema-pending";
}

export function forgetSqliteRowWatch(database: DatabaseSync): void {
  state.coverage.delete(database);
}

/** Every statement of one write must be watched for its row list to be complete. */
export function noteSqliteRowWatchStatement(
  database: DatabaseSync,
  schemaChange: boolean,
  mayReplaceRows: boolean,
): void {
  const coverage = state.coverage.get(database);
  if (!coverage) {
    return;
  }
  // A table rebuild can drop this connection's triggers before the batch exposes a commit.
  if (schemaChange) {
    state.coverage.set(database, "schema-pending");
  }
  if (coverage !== "ready" || schemaChange || mayReplaceRows) {
    state.writes.set(database, null);
  } else if (!state.writes.has(database)) {
    state.writes.set(database, { rows: new Set(), maySpanTransactions: false });
  }
}

/** A compound control can commit and begin again before the observer sees settlement. */
export function settleSqliteRowWatchControl(
  database: DatabaseSync,
  control: SqliteTransactionControl,
  nativeDepth: number,
  rolledBack: boolean,
): void {
  const write = state.writes.get(database);
  if (write) {
    write.maySpanTransactions ||= !control.single || nativeDepth > 0;
    if (rolledBack && !write.maySpanTransactions) {
      write.rows.clear();
    }
  }
}

/** Undefined means the write's effect on watched rows is unknown. */
export function takeSqliteRowWatchWrite(database: DatabaseSync): ReadonlySet<number> | undefined {
  const write = state.writes.get(database);
  state.writes.delete(database);
  return write?.rows;
}
