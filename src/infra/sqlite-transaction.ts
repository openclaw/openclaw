import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { isMainThread, threadId } from "node:worker_threads";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  attributesSqliteStatements,
  startSqliteStatementTiming,
} from "./database-engine/observation.js";
import { clearNodeSqliteKyselyCacheForDatabase } from "./kysely-sync-cache-state.js";
import { runWithMainThreadTask } from "./main-thread-stall.js";
import {
  assertSyncTransactionResult,
  isPostgresSqlConnection,
  type PostgresSqlConnection,
} from "./sql-connection.js";
import {
  sr01Native,
  sr01Outer,
  sr01Recovery,
  sr01Scoped,
  srAnswerActive,
  srAnswerCommitStep,
  srAnswerOuter,
} from "./sqlite-append-witness.js";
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
  const location = database.location();
  const canonical = location === null ? null : normalizeDatabasePath(location);
  writeAdmissionLocations.set(database, canonical);
  return canonical;
}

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

export function retainSqliteWriteAdmissionService(
  nativeLocations: readonly string[],
  service: () => void,
): () => void {
  const locations = new Set(nativeLocations.map(normalizeDatabasePath));
  const registrations = [...locations].map((location) => {
    const services = writeAdmissionServices.get(location) ?? new Set<() => void>();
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
  lockHolderOperation?: string;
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
  params.diagnostics.lockHolderOperation ??= holderAtWaitStart?.operation;
  let failure: { error: unknown } | undefined;
  let elapsedMs: number;
  try {
    runWithMainThreadTask(
      "sync-wait",
      () => {
        if (beginAdmission) {
          beginImmediateTransaction(params.db, beginAdmission);
        } else {
          const end =
            params.step === "commit" && sr01Scoped()
              ? sr01Native(params.db, "commit", params.diagnostics.transactionId)
              : undefined;
          const endAnswer =
            params.step === "commit" && srAnswerActive()
              ? srAnswerCommitStep(params.db, params.diagnostics.transactionId)
              : undefined;
          try {
            params.db.exec(params.sql);
          } catch (error) {
            end?.(false, error);
            throw error;
          } finally {
            endAnswer?.();
          }
          end?.(true);
        }
      },
      params.step === "begin" ? "sqlite-begin" : "sqlite-commit",
    );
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
    if (db[abortedTransactionSymbol] === aborted) {
      aborted.error = rollbackError;
    }
    throw rollbackError;
  } finally {
    clearNodeSqliteKyselyCacheForDatabase(db);
    try {
      db.close();
    } catch {}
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
  if (!commitStarted && db.isOpen && !db.isTransaction) {
    if (sr01Scoped()) sr01Recovery(db, "auto-rollback");
    discardSqliteTransactionState(db, error, "rolled-back");
    return;
  }
  const end = sr01Scoped() ? sr01Native(db, "rollback") : undefined;
  try {
    db.exec("ROLLBACK");
    end?.(true);
    if (sr01Scoped()) sr01Recovery(db, "rollback");
  } catch (rollbackError) {
    end?.(false, rollbackError);
    if (sr01Scoped()) sr01Recovery(db, "unknown");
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
  const leaveAnswer = srAnswerActive()
    ? srAnswerOuter(db, diagnostics.transactionId, operationLabel, reservedSourceFence)
    : undefined;
  const leaveWitness = sr01Scoped()
    ? sr01Outer(db, diagnostics.transactionId, operationLabel)
    : undefined;
  try {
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
    leaveWitness?.();
    leaveAnswer?.();
    if (writerSlot) {
      Atomics.compareExchange(writerSlot, 1, threadId + 1, 0);
    }
    try {
      if (timing?.diskRead) {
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
      if (timing) {
        const totals = timing.transactions;
        totals.admissionWaitMs =
          (totals.admissionWaitMs ?? 0) + hostAdmissionWaitMs + databaseAdmissionWaitMs;
        totals.lockWaitMs = (totals.lockWaitMs ?? 0) + beginMs;
        totals.commitMs = (totals.commitMs ?? 0) + commitMs;
        totals.nativeCommitMs = (totals.nativeCommitMs ?? 0) + diagnostics.nativeCommitMs;
        totals.lockHolderOperation ??= diagnostics.lockHolderOperation;
      }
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
            sqlMs,
            ...(statementTiming
              ? {
                  statementExecutionMs: Math.round(statementTiming.totalMs * 100) / 100,
                  callbackOtherMs:
                    Math.round(Math.max(0, sqlMs - statementTiming.totalMs) * 100) / 100,
                  callbackGcMs:
                    statementTiming.callbackGcMs === undefined
                      ? undefined
                      : Math.round(statementTiming.callbackGcMs * 100) / 100,
                }
              : {}),
            hostAdmissionWaitMs,
            databaseAdmissionWaitMs,
            commitMs,
            prepareCommitMs: diagnostics.prepareCommitMs,
            nativeCommitMs: diagnostics.nativeCommitMs,
          },
          ...(statementTiming ? { statementTiming: statementTiming.summarize() } : {}),
          thresholdMs: options?.slowTransactionHoldMs ?? DEFAULT_SLOW_TRANSACTION_HOLD_MS,
        });
      }
    } catch {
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
    return db.runTransaction(statement);
  }
  assertTransactionUsable(db);
  return withSqlitePostCommitPublications(db, () => {
    const location = writeAdmissionServices.size > 0 ? writeAdmissionLocation(db) : null;
    if (db.isTransaction || (location !== null && writeAdmissionServices.has(location))) {
      return runSqliteTransactionSync(db, statement, "immediate");
    }
    const result = runSqliteReadOperationSync(db, statement);
    assertSyncTransactionResult(result);
    return result;
  });
}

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
      await sleep(Math.min(25, Math.max(0, remainingMs())));
      assertTransactionUsable(db);
      if (remainingMs() <= 0) {
        throw error;
      }
    }
  }
}
