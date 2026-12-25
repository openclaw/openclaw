import {
  commitPostgresReadSnapshot,
  runPostgresReadSnapshotSync,
} from "../postgres-sync/transaction.js";
import { isPostgresSqlConnection, type EngineConnection } from "../sql-connection.js";
import { runSqliteReadSnapshotSync, type SqliteTransactionOptions } from "../sqlite-transaction.js";
import type { beginEngineStoreReadSnapshot } from "./adapters.js";

export function runOwnedReadSnapshotSync<T>(
  db: EngineConnection,
  operation: () => T,
  options?: SqliteTransactionOptions,
): T {
  if (isPostgresSqlConnection(db) && !db.isTransaction) {
    return runPostgresReadSnapshotSync(db, operation, options);
  }
  return runSqliteReadSnapshotSync(db, operation, options);
}

export function finishEngineStoreReadSnapshot(
  db: EngineConnection,
  snapshot: ReturnType<typeof beginEngineStoreReadSnapshot>,
  success: boolean,
): void {
  if (success && isPostgresSqlConnection(db) && db.isTransaction) {
    commitPostgresReadSnapshot(db);
  } else {
    snapshot.close();
  }
}
