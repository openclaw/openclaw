import {
  commitPostgresReadSnapshot,
  runPostgresReadSnapshotSync,
} from "../postgres-sync/transaction.js";
import { isPostgresSqlConnection, type EngineConnection } from "../sql-connection.js";
import { runSqliteReadSnapshotSync, type SqliteTransactionOptions } from "../sqlite-transaction.js";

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

export function beginOwnedReadSnapshot(db: EngineConnection) {
  if (db.isTransaction) {
    throw new Error("Streaming read snapshot requires a dedicated connection");
  }
  const postgres = isPostgresSqlConnection(db);
  // sqlite-allow-raw: The engine owns the explicit snapshot lifetime across asynchronous host ACKs.
  db.exec(postgres ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN DEFERRED");
  return {
    close(success: boolean) {
      if (!db.isTransaction) {
        return;
      }
      if (success && postgres) {
        commitPostgresReadSnapshot(db);
      } else {
        // sqlite-allow-raw: A read snapshot never publishes writes.
        db.exec("ROLLBACK");
      }
    },
  };
}
