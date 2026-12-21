import type { EngineConnection } from "../infra/sql-connection.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { runWithSqliteBusyTimeout } from "../infra/sqlite-busy-timeout.js";
import { withSqlitePostCommitPublications } from "../infra/sqlite-post-commit.js";
import {
  runSqliteImmediateTransactionSync,
  runSqliteSingleStatementSync,
  type SqliteTransactionOptions,
} from "../infra/sqlite-transaction.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const managedStateTransactions = resolveGlobalSingleton(
  Symbol.for("openclaw.managedStateTransactions"),
  () => new WeakSet<EngineConnection>(),
);
export function isManagedStateTransaction(database: EngineConnection): boolean {
  return database.isTransaction && managedStateTransactions.has(database);
}

export function runManagedStateTransaction<T>(
  database: EngineConnection,
  operation: () => T,
  options: SqliteTransactionOptions & { singleStatement?: true | "concurrent" },
): T {
  if (database.isTransaction && !managedStateTransactions.has(database)) {
    throw new Error(
      "Cannot join an unmanaged shared-state transaction; enter through runOpenClawStateWriteTransaction before BEGIN.",
    );
  }
  if (database.isTransaction && options.withCommit) {
    throw new Error(
      "A nested managed write cannot enforce a commit guard; guard the outer transaction instead.",
    );
  }
  const transaction = () =>
    withSqlitePostCommitPublications(database, () => {
      const outer = !database.isTransaction;
      if (outer) {
        managedStateTransactions.add(database);
      }
      try {
        if (options.singleStatement && isPostgresSqlConnection(database)) {
          if (options.singleStatement === "concurrent") {
            return database.runTransaction(operation, {
              concurrent: true,
              withCommit: options.withCommit,
            });
          }
          return options.withCommit
            ? database.runTransaction(operation, { withCommit: options.withCommit })
            : runSqliteSingleStatementSync(database, operation);
        }
        return options.singleStatement && !options.withCommit
          ? runSqliteSingleStatementSync(database, operation)
          : runSqliteImmediateTransactionSync(database, operation, options);
      } finally {
        if (outer) {
          managedStateTransactions.delete(database);
        }
      }
    });
  return options.busyTimeoutMs === undefined || isPostgresSqlConnection(database)
    ? transaction()
    : runWithSqliteBusyTimeout(database, options.busyTimeoutMs, transaction);
}
