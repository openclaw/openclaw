import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { enableNodeSqliteKyselyStatementCache } from "./kysely-sync-cache-state.js";
import { openNodeSqliteDatabase, resolveExistingSqliteFileUri } from "./node-sqlite.js";
import { runWithSqliteBusyTimeout } from "./sqlite-busy-timeout.js";
import {
  runSqliteImmediateTransactionSync,
  type SqliteTransactionOptions,
} from "./sqlite-transaction.js";

export type ExistingSqliteTransaction = <T>(
  operation: () => T,
  options?: SqliteTransactionOptions,
) => T;

type ExistingSqliteReadOptions = {
  busyTimeoutMs: number;
  assertIdentity: () => void;
  validate?: (database: DatabaseSync) => void;
};
type ExistingSqliteOperation<T> = (
  database: DatabaseSync,
  transact: ExistingSqliteTransaction,
) => T;
type RetainedReader = { database?: DatabaseSync };

export function createExistingSqliteRollbackReader(
  pathname: string,
  options: ExistingSqliteReadOptions,
) {
  const retained: RetainedReader = {};
  let disposed = false;
  const close = () => {
    const database = retained.database;
    retained.database = undefined;
    if (database?.isOpen) {
      database.close();
    }
  };
  return Object.assign(
    <T>(operation: ExistingSqliteOperation<T>): T => {
      if (disposed || retained.database?.isTransaction) {
        throw new Error("Existing SQLite reader is closed or already in use.");
      }
      try {
        return withExistingSqliteRollbackDatabase(
          pathname,
          { ...options, write: false },
          operation,
          retained,
        );
      } catch (error) {
        close();
        throw error;
      }
    },
    {
      [Symbol.dispose]() {
        disposed = true;
        close();
      },
    },
  );
}

export function withExistingSqliteRollbackDatabase<T>(
  pathname: string,
  options: ExistingSqliteReadOptions & { write: boolean },
  operation: ExistingSqliteOperation<T>,
  retained?: RetainedReader,
): T {
  options.assertIdentity();
  if (fs.statSync(pathname).size === 0) {
    throw new Error("Existing SQLite storage is empty.");
  }
  const existing = retained?.database;
  const reader =
    existing ??
    openNodeSqliteDatabase(pathname, { readOnly: true, timeout: options.busyTimeoutMs });
  if (retained && !retained.database) {
    enableNodeSqliteKyselyStatementCache(reader);
    retained.database = reader;
  }
  let writer: DatabaseSync | undefined;
  let snapshotOpen = false;
  let normalLocking = false;
  const releaseReader = () => {
    if (!reader.isOpen) {
      return;
    }
    try {
      if (snapshotOpen && reader.isTransaction) {
        reader.exec("ROLLBACK"); // sqlite-allow-raw -- End our read-only snapshot before closing.
        if (normalLocking) {
          reader.exec("PRAGMA page_count"); // sqlite-allow-raw -- Drop the lock retained from EXCLUSIVE mode.
        }
      }
      snapshotOpen = false;
    } finally {
      if (!retained) {
        reader.close();
      }
    }
  };
  try {
    reader.exec("PRAGMA locking_mode = EXCLUSIVE"); // sqlite-allow-raw -- Refuse foreign WAL without creating sidecars.
    reader.exec("BEGIN"); // sqlite-allow-raw -- Hold the read lock across writer admission.
    snapshotOpen = true;
    const mode = reader.prepare("PRAGMA journal_mode").get()?.journal_mode; // sqlite-allow-raw -- Observe, never change, the native journaling mode.
    if (!["delete", "truncate", "persist"].includes(String(mode))) {
      throw new Error("Existing SQLite storage requires rollback journal mode.");
    }
    reader.exec("PRAGMA locking_mode = NORMAL"); // sqlite-allow-raw -- Restore connection-local lock policy.
    normalLocking = true;
    if (!existing) {
      options.validate?.(reader);
    }
    if (!options.write) {
      return operation(reader, () => {
        throw new Error("Read-only SQLite observation cannot admit a writer.");
      });
    }
    writer = openNodeSqliteDatabase(resolveExistingSqliteFileUri(pathname), {
      timeout: options.busyTimeoutMs,
    });
    const database = writer;
    return operation(database, (write, transactionOptions) => {
      return runWithSqliteBusyTimeout(database, 0, (restore) =>
        runSqliteImmediateTransactionSync(
          database,
          () => {
            if (snapshotOpen) {
              releaseReader();
            }
            restore();
            options.assertIdentity();
            return write();
          },
          transactionOptions,
        ),
      );
    });
  } finally {
    try {
      if (writer?.isOpen) {
        writer.close();
      }
    } finally {
      releaseReader();
    }
  }
}
