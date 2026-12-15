import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { readSqliteDatabaseScopedWriteToken } from "../infra/sqlite-database-admission.js";
import { stageSqliteTransactionState } from "../infra/sqlite-post-commit.js";

type AuditRetentionState = {
  rowCount: number;
  nextExpiryAt: number;
  writeToken: string;
};

type AuditRetentionPrunerConfig = {
  writeScope: string;
  retentionMs: number;
  readRowCount: (db: EngineConnection) => number;
  readOldestTimestamp: (db: EngineConnection) => number | undefined;
  deleteExpired: (db: EngineConnection, now: number, limit: number) => number;
  deleteOverflow: (db: EngineConnection, limit: number) => number;
};

export function createAuditRetentionPruner(config: AuditRetentionPrunerConfig) {
  const cache = new WeakMap<EngineConnection, AuditRetentionState>();

  const readNextExpiryAt = (db: EngineConnection): number =>
    (config.readOldestTimestamp(db) ?? Number.POSITIVE_INFINITY) + config.retentionMs;

  return {
    invalidate(db: EngineConnection): void {
      cache.delete(db);
    },
    pruneAfterInsert(
      db: EngineConnection,
      now: number,
      insertedAt: number,
      limits: { maxRows: number; pruneBatchRows: number },
    ): void {
      const writeToken = isPostgresSqlConnection(db)
        ? undefined
        : readSqliteDatabaseScopedWriteToken(db, config.writeScope);
      if (writeToken !== undefined) {
        stageSqliteTransactionState(db, {
          commit: () => {
            const current = cache.get(db);
            if (!current) {
              return;
            }
            const nextToken = readSqliteDatabaseScopedWriteToken(db, config.writeScope);
            if (nextToken === undefined) {
              cache.delete(db);
            } else {
              current.writeToken = nextToken;
            }
          },
          rollback: () => cache.delete(db),
          invalidate: () => cache.delete(db),
        });
      }
      const cached = writeToken === undefined ? undefined : cache.get(db);
      const retention =
        cached && cached.writeToken === writeToken
          ? {
              rowCount: cached.rowCount + 1,
              nextExpiryAt: Math.min(cached.nextExpiryAt, insertedAt + config.retentionMs),
            }
          : {
              rowCount: config.readRowCount(db),
              nextExpiryAt: readNextExpiryAt(db),
            };
      let remaining = limits.pruneBatchRows;
      let pruned = false;
      let staleCount = false;
      if (remaining > 0 && retention.nextExpiryAt < now) {
        const deleted = config.deleteExpired(db, now, remaining);
        retention.rowCount = Math.max(0, retention.rowCount - deleted);
        remaining = Math.max(0, remaining - deleted);
        pruned = true;
      }
      if (remaining > 0 && retention.rowCount > limits.maxRows) {
        const overflow = Math.min(remaining, Math.max(0, retention.rowCount - limits.maxRows));
        if (overflow > 0) {
          const deleted = config.deleteOverflow(db, overflow);
          if (deleted > 0) {
            retention.rowCount = Math.max(0, retention.rowCount - deleted);
            pruned = true;
          } else {
            staleCount = true;
          }
        }
      }
      if (writeToken !== undefined) {
        if (staleCount) {
          cache.delete(db);
        } else {
          if (pruned) {
            retention.nextExpiryAt = readNextExpiryAt(db);
          }
          cache.set(db, { ...retention, writeToken });
        }
      }
    },
  };
}
