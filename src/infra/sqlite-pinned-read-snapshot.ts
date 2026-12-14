import type { DatabaseSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { executeWithCachedStatement } from "./kysely-sync-cache-state.js";
import { sqliteErrorCode, sqliteExtendedResultCode } from "./sqlite-error-diagnostics.js";

const snapshots = resolveGlobalSingleton(
  Symbol.for("openclaw.sqlitePinnedReadSnapshots"),
  () => new WeakMap<DatabaseSync, object>(),
);

export function getSqlitePinnedReadSnapshot(db: DatabaseSync): object | undefined {
  return snapshots.get(db);
}

export type SqliteSchemaMarkers = { readonly schemaVersion: number; readonly userVersion: number };

export function readSqliteSchemaCookie(db: DatabaseSync) {
  return executeWithCachedStatement(
    db,
    "PRAGMA schema_version",
    [],
    (statement) => statement.get()?.schema_version,
  );
}

export function readSqliteSnapshotSchemaVersion(db: DatabaseSync): number {
  const cookie = readSqliteSchemaCookie(db);
  if (cookie === undefined) {
    throw new Error("SQLite schema_version query returned no row");
  }
  return Number(cookie);
}

export function runSqliteSchemaReadSnapshotSync<T>(
  db: DatabaseSync,
  operation: (pinnedSchemaVersion?: number) => T,
): T {
  const parent = snapshots.get(db);
  for (let attempt = 0; ; attempt += 1) {
    snapshots.set(db, parent ?? {});
    let acquiring = true;
    try {
      if (db.isTransaction) {
        const cookie = readSqliteSnapshotSchemaVersion(db);
        acquiring = false;
        return operation(cookie);
      }
      return executeWithCachedStatement(
        db,
        "SELECT EXISTS(SELECT 1 FROM main.sqlite_schema)",
        [],
        (statement) => {
          // sqlite-allow-raw: Keep the native catalog read open until the callback finishes.
          const cursor = statement.iterate();
          try {
            cursor.next();
            acquiring = false;
            return operation();
          } finally {
            const wasAcquiring = acquiring;
            acquiring = false;
            cursor.return?.();
            acquiring = wasAcquiring;
          }
        },
      );
    } catch (error) {
      if (
        !acquiring ||
        isMainThread ||
        attempt >= 4 ||
        (sqliteExtendedResultCode(error) !== 261 &&
          sqliteErrorCode(error) !== "SQLITE_BUSY_RECOVERY")
      ) {
        throw error;
      }
    } finally {
      if (!parent) {
        snapshots.delete(db);
      }
    }
  }
}
