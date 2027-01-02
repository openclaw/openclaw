// Provides SQLite transaction helpers with nested savepoints.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { isMainThread, threadId } from "node:worker_threads";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  attributesSqliteStatements,
  startSqliteStatementTiming,
} from "./database-engine/observation.js";
// The cache-state module keeps this lifecycle edge off the kysely value graph
// so cold control-plane paths using transactions do not load kysely.
import { clearNodeSqliteKyselyCacheForDatabase } from "./kysely-sync-cache-state.js";
import {
  assertSyncTransactionResult,
  isPostgresSqlConnection,
  type PostgresSqlConnection,
} from "./sql-connection.js";
import {
  readSqliteBusyTimeout,
  runWithSqliteBusyTimeout,
  shouldReportSqliteLockFailure,
} from "./sqlite-busy-timeout.js";
import {
  readSqliteTransactionWriter,
  recordSqliteTransactionWriter,
  sqliteTransactionWriterSlot,
} from "./sqlite-database-admission-context.js";
import { isSqliteLockError } from "./sqlite-error-diagnostics.js";
import {
  discardSqliteTransactionState,
  prepareSqliteTransactionCommit,
  withSqlitePostCommitPublications,
} from "./sqlite-post-commit.js";
import {
  captureSqliteReaderOwner,
  currentSqliteOperationTiming,
  readSqliteOperationHoldContext,
} from "./sqlite-reader-lifecycle.js";
import { runSqliteReadOperationSync } from "./sqlite-schema-facts.js";
import {
  logTransactionStep,
  transactionDiagnosticLabels,
  transactionLog,
  type SqliteBeginAdmissionDiagnostics,
} from "./sqlite-transaction-diagnostics.js";
import type {
  SqliteTransactionOptions,
  SqliteWorkerTransactionOptions,
  SynchronousSqliteCallback,
} from "./sqlite-transaction-types.js";
import type { SqliteWorkerDatabaseContext } from "./sqlite-worker-database-context.js";
import { normalizeDatabasePath } from "./sqlite-worker-identity.js";

export type { SqliteTransactionOptions } from "./sqlite-transaction-types.js";

const DEFAULT_SLOW_TRANSACTION_HOLD_MS = 1_000;

// The same native handle can cross transformed SDK module graphs. Retain the
// first terminal failure even when an inner caller catches it and continues.
const abortedTransactionSymbol = Symbol.for("openclaw.sqliteAbortedTransaction");
type TransactionDatabase = DatabaseSync & {
  [abortedTransactionSymbol]?: { error: unknown };
};

export function assertTransactionUsable(db: TransactionDatabase | PostgresSqlConnection): void {
  if (isPostgresSqlConnection(db)) {
    return;
  }
  const aborted = db[abortedTransactionSymbol];
  if (aborted) {
    throw aborted.error;
  }
}

const writeAdmissionServices = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteWriteAdmissionServices"),
  () => new Map<string, Set<() => void>>(),
);
const writeAdmissionLocations = new WeakMap<DatabaseSync, string | null>();

function writeAdmissionLocation(database: DatabaseSync): string | null {
  const cached = writeAdmissionLocations.get(database);
  if (cached !== undefined) {
    return cached;
  }
  // A native handle's filename is stable; normalize namespace aliases once, without filesystem IO.
  const location = database.location();
  const canonical = location === null ? null : normalizeDatabasePath(location);
  writeAdmissionLocations.set(database, canonical);
  return canonical;
}

/** Keep worker-owned lock holders serviceable across connections and module graphs. */
export async function withSqliteWriteAdmissionService<T>(
  database: DatabaseSync,
  service: () => void,
  operation: () => Promise<T>,
): Promise<T> {
  const location = writeAdmissionLocation(database);
  if (location === null) {
    throw new Error("SQLite write admission service requires a file-backed database");
  }
  const release = retainSqliteWriteAdmissionService([location], service);
  try {
    return await operation();
  } finally {
    release();
  }
}

/** Locations come from the retained native owner; registration grants no write authority. */
export function retainSqliteWriteAdmissionService(
  nativeLocations: readonly string[],
  service: () => void,
): () => void {
  const locations = new Set(nativeLocations.map(normalizeDatabasePath));
  const registrations = [...locations].map((location) => {
    const services = writeAdmissionServices.get(location) ?? new Set<() => void>();
    // Separate reservations remain valid when the same owner retains two operations.
    const retained = () => service();
    services.add(retained);
    writeAdmissionServices.set(location, services);
    return { location, services, retained };
  });
  return () => {
    for (const { location, services, retained } of registrations) {
      services.delete(retained);
      if (services.size === 0 && writeAdmissionServices.get(location) === services) {
        writeAdmissionServices.delete(location);
      }
    }
  };
}

/** A dedicated, data-free coordinator never commits. Return its rollback operation. */
export function beginSqliteCoordinatorReservation(
  database: DatabaseSync,
  location: string,
  busyTimeoutMs: number,
): () => void {
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new RangeError("Invalid coordinator timeout");
  }
  const services = writeAdmissionServices.get(normalizeDatabasePath(location));
  const deadline = performance.now() + busyTimeoutMs;
  for (;;) {
    const attemptTimeout = services
      ? Math.min(25, Math.max(0, Math.ceil(deadline - performance.now())))
      : busyTimeoutMs;
    try {
      // MEMORY avoids journal artifacts; apply the bounded timeout before any lock attempt.
      database.exec(
        `PRAGMA busy_timeout = ${attemptTimeout}; PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE;`,
      );
      return () => database.exec("ROLLBACK");
    } catch (error) {
      if (!services || !isSqliteLockError(error) || performance.now() >= deadline) {
        throw error;
      }
      for (const service of services) {
        service();
      }
    }
  }
}

function execNativeBegin(db: DatabaseSync, diagnostics: SqliteBeginAdmissionDiagnostics): void {
  const startedAt = Date.now();
  diagnostics.nativeAttempts += 1;
  try {
    db.exec("BEGIN IMMEDIATE");
  } finally {
    diagnostics.nativeMs += Date.now() - startedAt;
  }
}

function beginImmediateTransaction(
  db: DatabaseSync,
  diagnostics: SqliteBeginAdmissionDiagnostics,
): void {
  const location = writeAdmissionServices.size > 0 ? writeAdmissionLocation(db) : null;
  const services = location === null ? undefined : writeAdmissionServices.get(location);
  if (!services) {
    execNativeBegin(db, diagnostics);
    return;
  }
  const deadline = performance.now() + readSqliteBusyTimeout(db);
  while (true) {
    try {
      runWithSqliteBusyTimeout(
        db,
        Math.min(25, Math.max(0, Math.ceil(deadline - performance.now()))),
        () => execNativeBegin(db, diagnostics),
      );
      return;
    } catch (error) {
      if (!isSqliteLockError(error) || performance.now() >= deadline) {
        throw error;
      }
      // Only admission repeats. Services retain their own authority and settlement
      // rules; caller mutations and postcommit publication have not started yet.
      for (const service of services) {
        const startedAt = Date.now();
        diagnostics.serviceCalls += 1;
        try {
          service();
        } finally {
          diagnostics.serviceMs += Date.now() - startedAt;
        }
      }
      if (performance.now() >= deadline) {
        throw error;
      }
    }
  }
}

type SqliteTransactionStep = "begin" | "commit";
type SqliteTransactionMode = "deferred" | "immediate";
type SqliteTransactionDiagnostics = {
  transactionId: string;
  prepareCommitMs: number;
  nativeCommitMs: number;
};

function execTimedTransactionStep(params: {
  db: DatabaseSync;
  diagnostics: SqliteTransactionDiagnostics;
  options?: SqliteTransactionOptions;
  sql: string;
  step: SqliteTransactionStep;
}): number {
  const startedAt = Date.now();
  const beginAdmission =
    params.sql === "BEGIN IMMEDIATE"
      ? { nativeAttempts: 0, nativeMs: 0, serviceCalls: 0, serviceMs: 0 }
      : undefined;
  const holderAtWaitStart = beginAdmission
    ? readSqliteTransactionWriter(params.db, startedAt)
    : undefined;
  let failure: { error: unknown } | undefined;
  let elapsedMs: number;
  try {
    if (beginAdmission) {
      beginImmediateTransaction(params.db, beginAdmission);
    } else {
      params.db.exec(params.sql);
    }
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    elapsedMs = Date.now() - startedAt;
    if (params.step === "commit") {
      params.diagnostics.nativeCommitMs += elapsedMs;
    }
    if (
      !failure ||
      (isSqliteLockError(failure.error) &&
        shouldReportSqliteLockFailure(params.db) &&
        !(params.step === "begin" && params.options?.beginLockFailureReporting === "suppress"))
    ) {
      logTransactionStep(
        {
          beginAdmission,
          db: params.db,
          elapsedMs,
          holderAtWaitStart,
          options: params.options,
          step: params.step,
          transactionId: params.diagnostics.transactionId,
        },
        failure,
      );
    }
  }
  return elapsedMs;
}

function discardUnsafeConnection(db: TransactionDatabase, error: unknown): void {
  const aborted = { error };
  db[abortedTransactionSymbol] ??= aborted;
  try {
    discardSqliteTransactionState(db, error);
  } catch (rollbackError) {
    // Retain this failure's observer aggregate across outer and future admission checks.
    if (db[abortedTransactionSymbol] === aborted) {
      aborted.error = rollbackError;
    }
    throw rollbackError;
  } finally {
    clearNodeSqliteKyselyCacheForDatabase(db);
    try {
      db.close();
    } catch {
      // Preserve the primary failure. The transaction helper also refuses reuse
      // if the handle was already closed or a lifecycle close hook failed.
    }
  }
}

function abortImmediateTransaction(
  db: TransactionDatabase,
  error: unknown,
  commitStarted: boolean,
): void {
  if (db[abortedTransactionSymbol]) {
    return;
  }
  // SQLITE_IOERR/FULL can roll back an operation before commit starts. Once
  // the commit owner runs, no transaction may instead mean a durable COMMIT
  // followed by a guard failure or rejected Promise: retain conservative fencing.
  if (!commitStarted && db.isOpen && !db.isTransaction) {
    discardSqliteTransactionState(db, error, "rolled-back");
    return;
  }
  try {
    db.exec("ROLLBACK");
  } catch {
    // An abandoned transaction must not leak into later writes on this handle.
    discardUnsafeConnection(db, error);
  }
}

function runSqliteTransactionSync<T>(
  db: TransactionDatabase,
  operation: () => T,
  mode: SqliteTransactionMode,
  options?: SqliteTransactionOptions,
): T {
  if (db.isTransaction) {
    // SQLite targets the most recent matching savepoint. Reusing its name keeps
    // nested native/SDK calls correct without module-local depth or counters.
    db.exec("SAVEPOINT openclaw_tx_nested");
    try {
      const result = runSqliteReadOperationSync(db, operation);
      assertSyncTransactionResult(result);
      assertTransactionUsable(db);
      db.exec("RELEASE SAVEPOINT openclaw_tx_nested");
      return result;
    } catch (error) {
      const failure = db[abortedTransactionSymbol];
      if (failure) {
        throw failure.error;
      }
      try {
        db.exec("ROLLBACK TO SAVEPOINT openclaw_tx_nested");
        db.exec("RELEASE SAVEPOINT openclaw_tx_nested");
      } catch {
        // SQLITE_FULL and RAISE(ROLLBACK) can remove the entire transaction,
        // including its savepoints. Never let a caught failure autocommit later.
        discardUnsafeConnection(db, error);
      }
      throw error;
    }
  }

  const timing = currentSqliteOperationTiming();
  const prepareMs = timing ? Date.now() - timing.preparedAtMs : undefined;
  const diagnostics = { transactionId: randomUUID(), prepareCommitMs: 0, nativeCommitMs: 0 };
  const beginMs = execTimedTransactionStep({
    db,
    diagnostics,
    options,
    sql: mode === "immediate" ? "BEGIN IMMEDIATE" : "BEGIN",
    step: "begin",
  });
  if (timing) {
    timing.transactions.count += 1;
  }
  return settleSqliteTransactionSync(db, operation, mode, beginMs, prepareMs, options, diagnostics);
}

/** Settle a reservation acquired by the closed, multi-database worker fence. */
export function runSqliteReservedTransactionSync<T, CommitResult = void>(
  db: DatabaseSync | PostgresSqlConnection,
  operation: SynchronousSqliteCallback<T>,
  options: SqliteWorkerTransactionOptions<CommitResult>,
): T {
  if (isPostgresSqlConnection(db)) {
    return db.runTransaction(operation, options, false, true);
  }
  assertTransactionUsable(db);
  if (isMainThread || !db.isTransaction) {
    throw new Error("SQLite reserved settlement requires a worker-owned transaction");
  }
  const diagnostics = { transactionId: randomUUID(), prepareCommitMs: 0, nativeCommitMs: 0 };
  return settleSqliteTransactionSync(
    db,
    operation,
    "immediate",
    0,
    undefined,
    options,
    diagnostics,
    true,
  );
}

function settleSqliteTransactionSync<T>(
  db: TransactionDatabase,
  operation: () => T,
  mode: SqliteTransactionMode,
  beginMs: number,
  prepareMs: number | undefined,
  options: SqliteTransactionOptions | undefined,
  diagnostics: SqliteTransactionDiagnostics,
  reservedSourceFence = false,
): T {
  const timing = currentSqliteOperationTiming();
  const transactionStartedAt = Date.now();
  const writerSlot = mode === "immediate" ? sqliteTransactionWriterSlot(db) : undefined;
  if (writerSlot) {
    recordSqliteTransactionWriter(
      writerSlot,
      options?.operationLabel || captureSqliteReaderOwner()?.operation || "unlabeled",
      transactionStartedAt,
    );
  }
  const admissionWaitBefore = timing?.hostAdmissionWaitMs ?? 0;
  const databaseAdmissionWaitBefore = timing?.databaseAdmissionWaitMs ?? 0;
  let commitMs = 0;
  const commit = () => {
    const startedAt = Date.now();
    const databaseAdmissionWaitBeforeCommit = timing?.databaseAdmissionWaitMs ?? 0;
    try {
      try {
        prepareSqliteTransactionCommit(db);
      } finally {
        diagnostics.prepareCommitMs += Date.now() - startedAt;
      }
      execTimedTransactionStep({ db, diagnostics, options, sql: "COMMIT", step: "commit" });
    } finally {
      // Schema publication can exchange metadata during COMMIT; count that wait only once.
      commitMs +=
        Date.now() -
        startedAt -
        ((timing?.databaseAdmissionWaitMs ?? 0) - databaseAdmissionWaitBeforeCommit);
    }
  };
  let commitStarted = false;
  const operationLabel = options?.operationLabel || captureSqliteReaderOwner()?.operation;
  const hydration = operationLabel?.startsWith("sessions.transcript-hydration.") === true;
  let statementTiming: ReturnType<ReturnType<typeof startSqliteStatementTiming>> | undefined;
  try {
    // Share admitted schema inside rollback protection unless the source fence already owns it.
    // GC sampling stays hydration-only: joining it restarts the native profiler per call.
    const stopStatementTiming =
      operationLabel && attributesSqliteStatements(operationLabel)
        ? startSqliteStatementTiming(hydration)
        : undefined;
    let result: T;
    try {
      result = reservedSourceFence ? operation() : runSqliteReadOperationSync(db, operation);
    } finally {
      statementTiming = stopStatementTiming?.();
    }
    assertSyncTransactionResult(result);
    assertTransactionUsable(db);
    commitStarted = true;
    if (options?.withCommit) {
      assertSyncTransactionResult(options.withCommit(commit));
    } else {
      commit();
    }
    return result;
  } catch (error) {
    abortImmediateTransaction(db, error, commitStarted);
    assertTransactionUsable(db);
    throw error;
  } finally {
    // COMMIT may have admitted a different worker before this finally resumes.
    if (writerSlot) {
      Atomics.compareExchange(writerSlot, 1, threadId + 1, 0);
    }
    // Include COMMIT and failed holders: both keep other writers waiting too.
    try {
      if (timing?.diskRead) {
        // Borrow the last transaction's existing identifiers/counts until operation settlement.
        timing.diskRead.context = options?.diagnosticContext;
      }
      const elapsedMs = Date.now() - transactionStartedAt;
      const hostAdmissionWaitMs = (timing?.hostAdmissionWaitMs ?? 0) - admissionWaitBefore;
      const databaseAdmissionWaitMs =
        (timing?.databaseAdmissionWaitMs ?? 0) - databaseAdmissionWaitBefore;
      const sqlMs = Math.max(
        0,
        elapsedMs - hostAdmissionWaitMs - databaseAdmissionWaitMs - commitMs,
      );
      if (!(elapsedMs < (options?.slowTransactionHoldMs ?? DEFAULT_SLOW_TRANSACTION_HOLD_MS))) {
        (options?.logger ?? transactionLog).warn("slow SQLite transaction hold", {
          async: false,
          callbackKind: "application-transaction",
          isMainThread,
          mode,
          pid: process.pid,
          threadId,
          transactionId: diagnostics.transactionId,
          ...transactionDiagnosticLabels(db, options),
          ...(timing?.holdContext || (hydration && timing?.hydrationActiveEvents !== undefined)
            ? { context: readSqliteOperationHoldContext(options?.diagnosticContext, hydration) }
            : {}),
          startedAt: new Date(transactionStartedAt).toISOString(),
          elapsedMs,
          phases: {
            prepareMs,
            beginMs,
            // This legacy field includes application work between native statements.
            sqlMs,
            ...(statementTiming
              ? {
                  statementExecutionMs: Math.round(statementTiming.totalMs * 100) / 100,
                  // Residual includes JS, preparation, GC and scheduling; neither field is CPU time.
                  callbackOtherMs:
                    Math.round(Math.max(0, sqlMs - statementTiming.totalMs) * 100) / 100,
                  // Overlaps statement/other wall time; never subtract GC from both.
                  callbackGcMs:
                    statementTiming.callbackGcMs === undefined
                      ? undefined
                      : Math.round(statementTiming.callbackGcMs * 100) / 100,
                }
              : {}),
            hostAdmissionWaitMs,
            databaseAdmissionWaitMs,
            commitMs,
            // Raw elapsed boundaries, including admission/wrappers and scheduling.
            // nativeCommitMs is db.exec("COMMIT"), not isolated SQLite/storage time;
            // unlike legacy commitMs, these do not subtract metadata admission.
            prepareCommitMs: diagnostics.prepareCommitMs,
            nativeCommitMs: diagnostics.nativeCommitMs,
          },
          ...(statementTiming ? { statementTiming: statementTiming.summarize() } : {}),
          thresholdMs: options?.slowTransactionHoldMs ?? DEFAULT_SLOW_TRANSACTION_HOLD_MS,
        });
      }
    } catch {
      // Diagnostics cannot change an already-settled transaction's outcome.
    } finally {
      if (timing) {
        timing.preparedAtMs = Date.now();
        if (timing.hydrationActiveEvents !== undefined) {
          timing.hydrationActiveEvents = undefined;
        }
      }
    }
  }
}

/** Run synchronous reads against one deferred SQLite snapshot. */
export function runSqliteDeferredTransactionSync<T>(
  db: DatabaseSync | PostgresSqlConnection,
  operation: () => T,
  options?: SqliteTransactionOptions,
): T {
  if (isPostgresSqlConnection(db)) {
    return db.runTransaction(operation, options);
  }
  assertTransactionUsable(db);
  return withSqlitePostCommitPublications(db, () =>
    runSqliteTransactionSync(db, operation, "deferred", options),
  );
}

/** Read-only composition reuses the caller's snapshot and rollback owner. */
export function runSqliteReadSnapshotSync<T>(
  db: DatabaseSync | PostgresSqlConnection,
  operation: () => T,
  options?: SqliteTransactionOptions,
): T {
  if (isPostgresSqlConnection(db)) {
    if (db.isTransaction) {
      const result = operation();
      assertSyncTransactionResult(result);
      return result;
    }
    return db.runTransaction(operation, options, true);
  }
  assertTransactionUsable(db);
  if (!db.isTransaction) {
    return runSqliteDeferredTransactionSync(db, operation, options);
  }
  const result = runSqliteReadOperationSync(db, operation);
  assertSyncTransactionResult(result);
  assertTransactionUsable(db);
  return result;
}

export function runSqliteImmediateTransactionSync<T>(
  ...args: [
    db: DatabaseSync | PostgresSqlConnection,
    operation: () => T,
    options?: SqliteTransactionOptions,
  ]
): T;
export function runSqliteImmediateTransactionSync<T>(
  ...args: [db: DatabaseSync, operation: () => T, options?: SqliteTransactionOptions]
): T;
export function runSqliteImmediateTransactionSync<T>(
  db: DatabaseSync | PostgresSqlConnection,
  operation: () => T,
  options?: SqliteTransactionOptions,
): T {
  if (isPostgresSqlConnection(db)) {
    return db.runTransaction(operation, options);
  }
  assertTransactionUsable(db);
  return withSqlitePostCommitPublications(db, () =>
    runSqliteTransactionSync(db, operation, "immediate", options),
  );
}

/**
 * Execute one complete statement, then publish its receipts. Prepare inputs before
 * calling; the callback must not do fallible work after the native statement.
 * Existing transactions retain their savepoint and outer publication owner.
 */
export function runSqliteSingleStatementSync<T>(
  db: DatabaseSync | PostgresSqlConnection,
  statement: () => T,
): T;
export function runSqliteSingleStatementSync<T>(db: DatabaseSync, statement: () => T): T;
export function runSqliteSingleStatementSync<T>(
  db: DatabaseSync | PostgresSqlConnection,
  statement: () => T,
): T {
  if (isPostgresSqlConnection(db)) {
    // The store mutex also fences other connections' authority reads through
    // commit (including agent retirement), so single writes must still join it.
    return db.runTransaction(statement);
  }
  assertTransactionUsable(db);
  return withSqlitePostCommitPublications(db, () => {
    const location = writeAdmissionServices.size > 0 ? writeAdmissionLocation(db) : null;
    // A worker can hold the writer lock while awaiting this host's commit grant.
    // Reserve through the serviceable BEGIN owner before entering the callback.
    if (db.isTransaction || (location !== null && writeAdmissionServices.has(location))) {
      return runSqliteTransactionSync(db, statement, "immediate");
    }
    const result = runSqliteReadOperationSync(db, statement);
    assertSyncTransactionResult(result);
    return result;
  });
}

/** Obtain host admission before taking the writer lock; revalidate before physical commit. */
export function runSqliteWorkerTransactionSync<T, CommitResult = void>(
  context: Omit<SqliteWorkerDatabaseContext, "database"> & {
    database: DatabaseSync | PostgresSqlConnection;
  },
  operation: SynchronousSqliteCallback<T>,
  options?: SqliteWorkerTransactionOptions<CommitResult>,
): T {
  if (isPostgresSqlConnection(context.database)) {
    context.admit("transaction");
    return context.database.runTransaction(operation, {
      ...options,
      withCommit(commit) {
        context.admit("commit");
        return options?.withCommit ? options.withCommit(commit) : commit();
      },
    });
  }
  assertTransactionUsable(context.database);
  context.admit("transaction");
  return runSqliteImmediateTransactionSync(context.database, operation, {
    ...options,
    withCommit(commit) {
      context.admit("commit");
      return options?.withCommit ? options.withCommit(commit) : commit();
    },
  });
}

/** Prepare outside the transaction; yield for admission without replaying admitted writes. */
export async function runSqliteImmediateTransaction<T>(
  db: DatabaseSync | PostgresSqlConnection,
  prepare: () => Promise<(() => T) | undefined>,
  options?: SqliteTransactionOptions,
  admit: (write: () => T) => T | Promise<T> = (write) => write(),
): Promise<T | undefined> {
  if (isPostgresSqlConnection(db)) {
    if (db.isTransaction) {
      throw new Error("Asynchronous SQLite preparation cannot join an existing transaction");
    }
    const operation = await prepare();
    if (db.isTransaction) {
      throw new Error("SQLite preparation left a transaction open");
    }
    if (!operation) {
      return undefined;
    }
    return await admit(() => {
      if (db.isTransaction) {
        throw new Error("Asynchronous SQLite preparation cannot join an existing transaction");
      }
      return db.runTransaction(operation, options);
    });
  }
  assertTransactionUsable(db);
  if (db.isTransaction) {
    throw new Error("Asynchronous SQLite preparation cannot join an existing transaction");
  }
  const inheritedDeadlineNs = options?.beginDeadlineNs;
  const remainingMs = (() => {
    if (inheritedDeadlineNs !== undefined) {
      return () => Number(inheritedDeadlineNs - process.hrtime.bigint()) / 1_000_000;
    }
    const deadline = performance.now() + readSqliteBusyTimeout(db);
    return () => deadline - performance.now();
  })();
  let entered = false;
  while (true) {
    const operation = await prepare();
    assertTransactionUsable(db);
    if (db.isTransaction) {
      throw new Error("SQLite preparation left a transaction open");
    }
    if (!operation) {
      return undefined;
    }
    try {
      return await admit(() => {
        assertTransactionUsable(db);
        // Owner admission may wait; never join a transaction opened during that wait.
        if (db.isTransaction) {
          throw new Error("Asynchronous SQLite preparation cannot join an existing transaction");
        }
        return runWithSqliteBusyTimeout(
          db,
          0,
          (restore) =>
            runSqliteImmediateTransactionSync(
              db,
              () => {
                entered = true;
                restore();
                return operation();
              },
              options,
            ),
          { lockFailureReporting: "suppress" },
        );
      });
    } catch (error) {
      if (entered || !isSqliteLockError(error) || remainingMs() <= 0) {
        throw error;
      }
      // The synchronous helper restored connection policy and left no transaction.
      await sleep(Math.min(25, Math.max(0, remainingMs())));
      assertTransactionUsable(db);
      if (remainingMs() <= 0) {
        throw error;
      }
    }
  }
}
