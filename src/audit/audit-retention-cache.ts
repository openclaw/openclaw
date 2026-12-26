import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { readSqliteDatabaseSiblingWriteRevision } from "../infra/sqlite-database-admission.js";
import { stageSqliteTransactionState } from "../infra/sqlite-post-commit.js";

type AuditRetentionState = {
  rowCount: number;
  nextExpiryAt: number;
  siblingWriteRevision: number;
};

type AuditRetentionPrunerConfig = {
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
    prepare(db: EngineConnection): void {
      if (!isPostgresSqlConnection(db) && !db.isTransaction) {
        readSqliteDatabaseSiblingWriteRevision(db);
      }
    },
    invalidate(db: EngineConnection): void {
      cache.delete(db);
    },
    pruneAfterInsert(
      db: EngineConnection,
      now: number,
      insertedAt: number,
      limits: { maxRows: number; pruneBatchRows: number },
      insertedCount = 1,
    ): void {
      const siblingWriteRevision = isPostgresSqlConnection(db)
        ? undefined
        : readSqliteDatabaseSiblingWriteRevision(db);
      if (siblingWriteRevision !== undefined) {
        stageSqliteTransactionState(db, {
          commit: () => {},
          rollback: () => cache.delete(db),
          invalidate: () => cache.delete(db),
        });
      }
      const cached = siblingWriteRevision === undefined ? undefined : cache.get(db);
      const retention =
        cached && cached.siblingWriteRevision === siblingWriteRevision
          ? {
              rowCount: cached.rowCount + insertedCount,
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
      if (siblingWriteRevision !== undefined) {
        if (staleCount) {
          cache.delete(db);
        } else {
          if (pruned) {
            retention.nextExpiryAt = readNextExpiryAt(db);
          }
          cache.set(db, { ...retention, siblingWriteRevision });
        }
      }
    },
  };
}
