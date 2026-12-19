import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";
import { sqliteExtendedResultCode } from "./sqlite-error-diagnostics.js";
import { assertTransactionUsable } from "./sqlite-transaction.js";
import { SqliteWorkerAdmissionTimeoutError } from "./sqlite-worker-contract.js";
import { currentSqliteWorkerOperationAdmission } from "./sqlite-worker-operation-settlement.js";

// Release the writer before the serving Gateway's five-second lock budget expires.
export const SQLITE_WORKER_ADMISSION_DEADLINE_MS = 1_000;

/** The operation must finish rollback before a timed-out attempt can be replayed. */
export function retrySqliteWorkerAdmission<T>(
  operation: () => T,
  {
    maxAttempts,
    database,
    exhaustedMessage,
  }: {
    maxAttempts: number;
    database?: EngineConnection;
    exhaustedMessage?: string;
  },
): T {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      if (!(error instanceof SqliteWorkerAdmissionTimeoutError)) {
        throw error;
      }
      if (database) {
        assertTransactionUsable(database);
        if (!database.isOpen || database.isTransaction) {
          throw error;
        }
      }
      if (attempt >= maxAttempts) {
        throw exhaustedMessage ? new Error(exhaustedMessage, { cause: error }) : error;
      }
      const owner = currentSqliteWorkerOperationAdmission.getStore()?.owner;
      if (owner?.refusal === error) {
        delete owner.refusal;
      }
    }
  }
}

const SQLITE_BUSY = 5;
const BEGIN_RETRY_TIMEOUT_MS = { standard: 250, extended: 500 } as const;

// Repeat admission inside this worker command so later commands cannot overtake it.
// A failed write or an ambiguous commit must never be replayed.
export function retryBusyWorkerBegin<Database extends { db: EngineConnection }, Result>(
  database: Database,
  write: (database: Database) => Result,
  run: (operation: (database: Database) => Result, busyTimeoutMs?: number) => Result,
  retryWindow: keyof typeof BEGIN_RETRY_TIMEOUT_MS = "standard",
): Result {
  let entered = false;
  try {
    return run((current) => {
      entered = true;
      return write(current);
    });
  } catch (error) {
    const { db } = database;
    if (
      entered ||
      sqliteExtendedResultCode(error) !== SQLITE_BUSY ||
      isPostgresSqlConnection(db) ||
      !db.isOpen ||
      db.isTransaction
    ) {
      throw error;
    }
    assertTransactionUsable(db);
    return run(write, BEGIN_RETRY_TIMEOUT_MS[retryWindow]);
  }
}
