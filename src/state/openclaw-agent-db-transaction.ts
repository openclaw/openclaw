import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { readSqliteBusyTimeout } from "../infra/sqlite-busy-timeout.js";
import { withSqlitePostCommitPublications } from "../infra/sqlite-post-commit.js";
import {
  runSqliteImmediateTransaction,
  type SqliteTransactionOptions,
} from "../infra/sqlite-transaction.js";
import {
  assertAgentDeletionDatabaseCleanupAccess,
  getAgentDeletionDatabaseCleanup,
} from "./agent-deletion-cleanup.js";
import {
  enterLateSubagentBracketTransactionFrame,
  exitLateSubagentBracketTransactionFrame,
  withStagedLateSubagentBracketCommitFence,
} from "./late-subagent-bracket-fence.js";
import { retainAgentDatabase } from "./openclaw-agent-db-borrower.js";
import type {
  OpenClawAgentDatabase,
  OpenClawAgentDatabaseOptions,
} from "./openclaw-agent-db-contract.js";
import { getOpenClawAgentDatabaseIfOpen, openOpenClawAgentDatabase } from "./openclaw-agent-db.js";

/** Yield only for BEGIN admission; admitted writes and publications are never replayed. */
export async function runOpenClawAgentWriteWithYieldingAdmission<T>(
  operation: (database: OpenClawAgentDatabase) => T,
  options: OpenClawAgentDatabaseOptions,
  transactionOptions: Pick<
    SqliteTransactionOptions,
    "operationLabel" | "slowTransactionHoldMs"
  > = {},
): Promise<T | undefined> {
  const captured = {
    ...options,
    env: cloneEnvWithPlatformSemantics(options.env ?? process.env),
  };
  const database = openOpenClawAgentDatabase(captured);
  captured.path = database.path;
  const release = retainAgentDatabase(database.db);
  const deletionWithCommit = getAgentDeletionDatabaseCleanup(captured)?.withCommit;
  const ownsOuterTransaction = !isPostgresSqlConnection(database.db) && !database.db.isTransaction;
  enterLateSubagentBracketTransactionFrame(database.db);
  let committed = false;
  try {
    const result = await runSqliteImmediateTransaction(
      database.db,
      async () => () => {
        assertAgentDeletionDatabaseCleanupAccess(database, captured);
        return operation(database);
      },
      {
        ...transactionOptions,
        ...(isPostgresSqlConnection(database.db)
          ? {}
          : { busyTimeoutMs: readSqliteBusyTimeout(database.db) }),
        databaseLabel: database.path,
        operationLabel: transactionOptions.operationLabel ?? "agent.write",
        withCommit: ownsOuterTransaction
          ? (commit) => {
              if (deletionWithCommit) {
                deletionWithCommit(() =>
                  withStagedLateSubagentBracketCommitFence(database.db, commit),
                );
              } else {
                withStagedLateSubagentBracketCommitFence(database.db, commit);
              }
            }
          : deletionWithCommit,
      },
      (write) => {
        if (getOpenClawAgentDatabaseIfOpen(captured) !== database) {
          throw new Error(`Agent database closed or replaced before write: ${database.path}`);
        }
        // BEGIN yields; admitted writes retain the connection's bounded COMMIT wait for readers.
        return withSqlitePostCommitPublications(database.db, write);
      },
    );
    committed = true;
    return result;
  } finally {
    exitLateSubagentBracketTransactionFrame(database.db, committed);
    release();
  }
}
