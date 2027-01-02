import { createHash } from "node:crypto";
import { POSTGRES_MAINTENANCE_STATEMENT_TIMEOUT_MS } from "../database-engine/policy.js";
import { withPostgresWriter } from "../database-engine/writer-operation.js";
import { assertSyncTransactionResult, sqlPublicationAnchor } from "../sql-connection.js";
import type { PostgresSqlConnection, PostgresTransactionOptions } from "../sql-connection.js";
import {
  discardSqliteTransactionState,
  prepareSqliteTransactionCommit,
  withSqlitePostCommitPublications,
} from "../sqlite-post-commit.js";
import { currentSqliteOperationTiming } from "../sqlite-reader-lifecycle.js";
import { beginPostgresReadSnapshotScope } from "../sqlite-schema-facts.js";
import { hasSqliteWorkerOutcomeUnknown } from "../sqlite-worker-contract.js";
import { currentSqliteWorkerOperationAdmission } from "../sqlite-worker-operation-settlement.js";

const sessionTransactions = new WeakMap<PostgresSqlConnection, ReadonlySet<string>>();
function lockKeys(value: string | readonly string[]) {
  return new Set(
    (typeof value === "string" ? [value] : value).map((name) => name.trim().toLowerCase()),
  );
}

const committingReads = new WeakSet<PostgresSqlConnection>();

function runWriteStep(phase: "lockWaitMs" | "commitMs", run: () => void) {
  const totals = currentSqliteOperationTiming()?.transactions;
  if (!totals) {
    return run();
  }
  const previous = totals.postgresPhase;
  totals.postgresPhase = phase;
  try {
    run();
  } finally {
    totals.postgresPhase = previous;
  }
}

export function lockPostgresSourceSync(db: PostgresSqlConnection): void {
  runWriteStep("lockWaitMs", () => {
    db.prepare("SELECT pg_advisory_xact_lock(?)").get(db.advisoryLockKey);
  });
}

export function commitPostgresReadSnapshot(db: PostgresSqlConnection): void {
  try {
    assertPostgresOperationCurrent();
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  committingReads.add(db);
  try {
    // sqlite-allow-raw: Only a successful owned PostgreSQL read snapshot commits.
    db.exec("COMMIT");
  } finally {
    committingReads.delete(db);
  }
}

export function isCommittingPostgresReadSnapshot(db: PostgresSqlConnection): boolean {
  return committingReads.has(db);
}

function assertPostgresOperationCurrent(): void {
  const scope = currentSqliteWorkerOperationAdmission.getStore();
  if (scope && (!scope.active || scope.owner.refusal)) {
    throw scope.owner.refusal ?? new Error("PostgreSQL worker operation is no longer active");
  }
}

export function tryReservePostgresTransactionSync(db: PostgresSqlConnection): boolean {
  db.exec("BEGIN ISOLATION LEVEL READ COMMITTED");
  return (
    db.prepare("SELECT pg_try_advisory_xact_lock(?) AS acquired").get(db.advisoryLockKey)
      ?.acquired === 1
  );
}

export function runPostgresTransactionSync<T>(
  db: PostgresSqlConnection,
  operation: () => T,
  options?: PostgresTransactionOptions,
  readOnly = false,
  reserved = false,
): T {
  return runTransaction(db, operation, options, readOnly ? "isolated" : "write", reserved);
}

export function matchesPostgresSnapshotInstance(db: PostgresSqlConnection, instance: string) {
  const [pid, started] = instance.split(":");
  return Boolean(
    pid &&
    started &&
    db
      .prepare(
        "SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pid = ?::int AND datname = current_database() AND (extract(epoch FROM backend_start)*1000000)::bigint = ?::bigint",
      )
      .get(pid, started),
  );
}

const snapshotInstances = new WeakMap<PostgresSqlConnection, string>();

export function snapshotReaderInstance(db: PostgresSqlConnection) {
  return snapshotInstances.get(db);
}

type ReadSnapshotOptions<T> = PostgresTransactionOptions & {
  readerInstance?: string;
  writerInstance?: string;
  shouldCommit?: (result: T) => boolean;
};

export function runPostgresReadSnapshotSync<T>(
  db: PostgresSqlConnection,
  operation: () => T,
  options?: ReadSnapshotOptions<T>,
): T {
  if (options?.writerInstance && !db.isTransaction) {
    const instance = options.writerInstance;
    return withPostgresWriter(() => {
      if (db.snapshotEndpoint !== "writer" || !matchesPostgresSnapshotInstance(db, instance)) {
        throw new Error("PostgreSQL writer snapshot belongs to a different instance");
      }
      return runTransaction(db, operation, options, "snapshot", false);
    });
  }
  if (!options?.readerInstance || db.isTransaction) {
    return runTransaction(db, operation, options, "snapshot", false);
  }
  snapshotInstances.set(db, options.readerInstance);
  try {
    return runTransaction(db, operation, options, "snapshot", false);
  } finally {
    snapshotInstances.delete(db);
  }
}

function runTransaction<T>(
  db: PostgresSqlConnection,
  operation: () => T,
  options: ReadSnapshotOptions<T> | undefined,
  mode: "write" | "isolated" | "snapshot",
  reserved: boolean,
): T {
  const readOnly = mode !== "write";
  assertPostgresOperationCurrent();
  const anchor = sqlPublicationAnchor(db);
  return withSqlitePostCommitPublications(anchor, () => {
    const nested = db.isTransaction && !reserved;
    const held = nested ? sessionTransactions.get(db) : undefined;
    if (held && options?.maintenance) {
      throw new Error("Maintenance requires an exclusive PostgreSQL store transaction");
    }
    if (held && options?.postgresSessionKey !== undefined) {
      const keys = lockKeys(options.postgresSessionKey);
      if (keys.size === 0) {
        throw new Error("Nested PostgreSQL write requires the exclusive store lock");
      }
      if ([...keys].some((key) => !held.has(key))) {
        throw new Error("Nested PostgreSQL write exceeds the reserved session keys");
      }
    }
    let writeCommitted = false;
    let closeReadScope: (() => void) | undefined;
    try {
      if (readOnly && !nested) {
        closeReadScope = beginPostgresReadSnapshotScope(db);
      }
      if (nested) {
        db.exec("SAVEPOINT openclaw_tx_nested");
      } else if (!db.isTransaction) {
        const requested = options?.postgresSessionKey;
        const session =
          !readOnly && !options?.maintenance && requested?.length ? requested : undefined;
        let begin = "BEGIN ISOLATION LEVEL READ COMMITTED";
        if (readOnly) {
          begin = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";
        } else if (session) {
          begin += `; SELECT pg_advisory_xact_lock_shared(${db.advisoryLockKey})`;
          const keys = lockKeys(session);
          sessionTransactions.set(db, keys);
          for (const name of [...keys].toSorted()) {
            const key = createHash("sha256").update(`${db.advisoryLockKey}:${name}`).digest();
            begin += `; SELECT pg_advisory_xact_lock(${key.readInt32BE(0)}, ${key.readInt32BE(4)})`;
          }
        } else {
          begin += `; SELECT pg_advisory_xact_lock(${db.advisoryLockKey})`;
        }
        if (readOnly) {
          db.exec(begin);
        } else {
          runWriteStep("lockWaitMs", () => db.exec(begin));
        }
      }
      const previousTimeout =
        options?.maintenance && nested
          ? String(db.prepare("SHOW statement_timeout").get()!.statement_timeout)
          : undefined;
      if (options?.maintenance) {
        db.exec(`SET LOCAL statement_timeout = '${POSTGRES_MAINTENANCE_STATEMENT_TIMEOUT_MS}ms'`);
      }
      const result = operation();
      assertSyncTransactionResult(result);
      if (nested) {
        if (previousTimeout !== undefined) {
          db.prepare("SELECT set_config('statement_timeout', ?, true)").get(previousTimeout);
        }
        db.exec("RELEASE SAVEPOINT openclaw_tx_nested");
      } else {
        const commit = () => {
          if (mode === "snapshot" && options?.shouldCommit?.(result) !== false) {
            commitPostgresReadSnapshot(db);
            return;
          }
          assertPostgresOperationCurrent();
          if (readOnly) {
            db.exec("ROLLBACK");
          } else {
            prepareSqliteTransactionCommit(db);
            runWriteStep("commitMs", () => db.exec("COMMIT"));
            writeCommitted = true;
          }
        };
        if (options?.withCommit) {
          assertSyncTransactionResult(options.withCommit(commit));
        } else {
          commit();
        }
      }
      return result;
    } catch (error) {
      let unsafe = hasSqliteWorkerOutcomeUnknown(error) || writeCommitted;
      if (!unsafe) {
        try {
          if (nested) {
            db.exec("ROLLBACK TO SAVEPOINT openclaw_tx_nested");
            db.exec("RELEASE SAVEPOINT openclaw_tx_nested");
          } else if (db.isTransaction) {
            db.exec("ROLLBACK");
          }
        } catch {
          unsafe = true;
        }
      }
      if (unsafe) {
        try {
          discardSqliteTransactionState(db, error, "unknown");
        } finally {
          try {
            db.close();
          } catch {}
        }
      }
      throw error;
    } finally {
      if (!nested) {
        sessionTransactions.delete(db);
      }
      closeReadScope?.();
    }
  });
}

export function beginPostgresReadOnlyTransaction(
  db: PostgresSqlConnection,
): (success: boolean) => void {
  if (db.isTransaction) {
    throw new Error("A held PostgreSQL read snapshot requires an idle connection");
  }
  assertPostgresOperationCurrent();
  const closeReadScope = beginPostgresReadSnapshotScope(db);
  const end = (success: boolean) => {
    try {
      if (db.isTransaction && success) {
        commitPostgresReadSnapshot(db);
      } else if (db.isTransaction) {
        db.exec("ROLLBACK");
      }
    } catch (error) {
      try {
        db.close();
      } catch {}
      if (success) {
        throw error;
      }
    } finally {
      closeReadScope();
    }
  };
  try {
    db.exec("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  } catch (error) {
    end(false);
    throw error;
  }
  return end;
}
