// The native writer records which watched rows a write actually changed, deletions included.
// A write it cannot account for completely is reported as unknown and invalidates every row.
import type { DatabaseSync } from "node:sqlite";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  placementGrantWatchedRows,
  sqliteWatchedRowScope,
} from "../state/openclaw-state-row-watch.js";
import {
  exchangeSqliteDatabaseAdmission,
  sqliteDatabaseAdmissionState,
} from "./sqlite-database-admission-context.js";
import type { Admission } from "./sqlite-database-admission-record.js";
import {
  advanceSqliteDatabaseGeneration,
  readSqliteDatabaseGeneration,
} from "./sqlite-database-generation.js";
import type { NativeSqlite } from "./sqlite-native-observer.js";
import type { SqliteTransactionControl } from "./sqlite-schema-mutation.js";
import type { SqliteSchemaFacts } from "./sqlite-schema-scope.js";
import { renderSqliteTempTriggers } from "./sqlite-temp-generation-schema.js";

const ROW_CHANGED = "openclaw_watched_row_changed";

const state = resolveGlobalSingleton(Symbol.for("openclaw.sqliteRowWatch"), () => ({
  coverage: new WeakMap<DatabaseSync, "ready" | "schema-pending" | "unavailable">(),
  writes: new WeakMap<DatabaseSync, { rows: Set<string>; maySpanTransactions: boolean } | null>(),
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
        const write = state.writes.get(database);
        const record = sqliteDatabaseAdmissionState.dataWriters.get(database);
        if (write && record) {
          const scope = sqliteWatchedRowScope(String(table), String(key));
          // Only receipts registered before the native write can be current during settlement.
          if (record.writeScopes.has(scope) || !hasCurrentScopeMap(record)) {
            write.rows.add(scope);
          }
        }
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

function hasCurrentScopeMap(record: Admission): boolean {
  return record.writeScopeRevision === readSqliteDatabaseGeneration(record, "writeScopeRevision");
}

/** Publish observed changes before the native writer clears its unsettled-write count. */
export function settleSqliteRowWatchWrite(database: DatabaseSync, record?: Admission): void {
  let write = state.writes.get(database);
  state.writes.delete(database);
  if (!record) {
    return;
  }
  if (write?.rows.size && !hasCurrentScopeMap(record)) {
    // A job normally receives the current scope map on dispatch. A later registration can
    // race that handoff; recover its exact cells through the same admission exchange.
    try {
      exchangeSqliteDatabaseAdmission(record);
    } catch {
      write = null;
    }
  }
  if (write) {
    for (const key of write.rows) {
      const revision = record.writeScopes.get(key);
      if (revision && Atomics.load(revision.state, 1) === 0) {
        Atomics.add(revision.state, 0, 1);
      } else if (!hasCurrentScopeMap(record)) {
        advanceSqliteDatabaseGeneration(record, "unknownRowRevision");
        return;
      }
    }
  } else {
    advanceSqliteDatabaseGeneration(record, "unknownRowRevision");
  }
}
