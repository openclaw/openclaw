import fs from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { GatewayScheduler, type GatewayScheduledJob } from "./gateway-scheduler.js";
import { readProcessMemoryLimitBytes } from "./host-memory.js";
import { registerNodeSqliteDisposeGuard } from "./kysely-sync-cache-state.js";
import {
  normalizeSqliteNonNegativeInteger,
  runWithSqliteBusyTimeout,
  setSqliteBusyTimeout,
} from "./sqlite-busy-timeout.js";
import {
  getSqliteDatabaseAdmission,
  onSqliteDatabaseWriteSettled,
  peekSqliteDatabaseAdmissionForPath,
  publishSqliteDatabaseAdmission,
  readSqliteDatabaseWriteRevision,
  type SqliteDatabaseAdmissionKey,
} from "./sqlite-database-admission.js";
import { isSqliteLockError } from "./sqlite-error-diagnostics.js";
import { createSqliteLifecycleAggregateError } from "./sqlite-lifecycle-errors.js";
import { schemaAdmission } from "./sqlite-schema-admission.js";
import {
  createSqliteWalCheckpoint,
  type SqliteWalCheckpointMode,
  type SqliteWalCheckpointOptions,
  type SqliteWalCheckpointSnapshot,
  type SqliteWalHealth,
} from "./sqlite-wal-checkpoint.js";
import { connectSqliteWalCheckpointer } from "./sqlite-wal-checkpointer.js";
import { resolvePathJournalPolicy } from "./sqlite-wal-filesystem.js";
import {
  reclaimSqliteWalFreePages,
  type SqliteWalReclamationOptions,
  type SqliteWalReclamationResult,
} from "./sqlite-wal-reclamation.js";
import {
  detectSqliteWalSplitBrain,
  terminateForSqliteWalSplitBrain,
  type SqliteWalSplitBrainEvent,
} from "./sqlite-wal-split-brain.js";
import {
  cancelSqliteWalWriteAdmission,
  createSqliteWalMaintenanceScheduler,
  DEFAULT_SQLITE_WAL_AUTOCHECKPOINT_PAGES,
  isSqliteWalWorkerMaintained,
  registerSqliteWalCheckpointDelegate,
  setSqliteWalAutoCheckpoint,
  type SqliteWalPeriodicRequest,
  type SqliteWalPeriodicResult,
} from "./sqlite-wal-write-admission.js";

export type { SqliteWalHealth } from "./sqlite-wal-checkpoint.js";
export type { SqliteWalReclamationResult } from "./sqlite-wal-reclamation.js";

const DEFAULT_SQLITE_WAL_CHECKPOINT_TICK_MS = 10 * 1000;
const MAX_SQLITE_WAL_CHECKPOINT_TICK_MS = 60 * 1000;
const SLOW_SQLITE_WAL_CHECKPOINT_MS = 250;
const DEFAULT_SQLITE_WAL_CHECKPOINT_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
export const EMERGENCY_SQLITE_WAL_BYTES = DEFAULT_SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES * 4;
const GIB = 1024 ** 3;
const MEDIUM_HOST_MEMORY_BYTES = 8 * GIB;
const LARGE_HOST_MEMORY_BYTES = 64 * GIB;
const MEDIUM_SQLITE_CACHE_KIB = 16_384;
const LARGE_SQLITE_CACHE_KIB = 65_536;
const MEDIUM_SQLITE_MMAP_BYTES = 256 * 1024 * 1024;
const LARGE_SQLITE_MMAP_BYTES = 2 * GIB;

function resolveSqlitePerformancePragmas(options?: {
  databasePath?: string;
  journalPolicy?: ReturnType<typeof resolvePathJournalPolicy>;
}): { cacheSizeKiB?: number; mmapSizeBytes?: number } {
  const databasePath = options?.databasePath;
  if (!databasePath || databasePath === ":memory:") {
    return {};
  }
  const total = os.totalmem();
  const constrained = readProcessMemoryLimitBytes();
  const effectiveBytes = constrained > 0 ? Math.min(total, constrained) : total;
  if (effectiveBytes < MEDIUM_HOST_MEMORY_BYTES) {
    return {};
  }
  const isLarge = effectiveBytes >= LARGE_HOST_MEMORY_BYTES;
  const allowMmap = process.platform !== "win32" && options?.journalPolicy === "wal";
  return {
    cacheSizeKiB: isLarge ? LARGE_SQLITE_CACHE_KIB : MEDIUM_SQLITE_CACHE_KIB,
    ...(allowMmap
      ? { mmapSizeBytes: isLarge ? LARGE_SQLITE_MMAP_BYTES : MEDIUM_SQLITE_MMAP_BYTES }
      : {}),
  };
}

export function applySqlitePerformancePragmas(
  db: DatabaseSync,
  options?: {
    databasePath?: string;
    journalPolicy?: ReturnType<typeof resolvePathJournalPolicy>;
  },
): void {
  const pragmas = resolveSqlitePerformancePragmas({
    databasePath: options?.databasePath ?? db.location() ?? undefined,
    journalPolicy: options?.journalPolicy,
  });
  if (pragmas.cacheSizeKiB !== undefined) {
    try {
      // sqlite-allow-raw -- Best-effort connection-local page cache size scaled to host RAM.
      db.exec(`PRAGMA cache_size = -${pragmas.cacheSizeKiB};`);
    } catch {}
  }
  if (pragmas.mmapSizeBytes !== undefined) {
    try {
      // sqlite-allow-raw -- Best-effort shared OS page-cache mmap on local POSIX WAL databases.
      db.exec(`PRAGMA mmap_size = ${pragmas.mmapSizeBytes};`);
    } catch {}
  }
}
const JOURNAL_MODE_RETRY_INTERVAL_MS = 10;
const JOURNAL_MODE_RETRY_SLEEP = new Int32Array(new SharedArrayBuffer(4));

const log = createSubsystemLogger("infra/sqlite-wal");
const maintenanceScheduler = new GatewayScheduler();
let nextMaintenanceId = 0;

// Checkpoint state belongs to the database admission and expires with it.
const COMPLETED_REVISION = 0;
const NEXT_PASSIVE_TICK_MS = 1;
const CHECKPOINT_COUNT = 2;
const CHECKPOINT_STATE_BYTES = 3 * BigInt64Array.BYTES_PER_ELEMENT;
const checkpointStateKey: SqliteDatabaseAdmissionKey<SharedArrayBuffer> = {
  name: "sqlite-wal-checkpoint-state",
  read: (value) =>
    value instanceof SharedArrayBuffer && value.byteLength === CHECKPOINT_STATE_BYTES
      ? value
      : undefined,
};

function sharedCheckpointState(db: DatabaseSync, writeRevision: number): BigInt64Array | undefined {
  let shared = getSqliteDatabaseAdmission(db, checkpointStateKey);
  if (!shared) {
    shared = new SharedArrayBuffer(CHECKPOINT_STATE_BYTES);
    Atomics.store(new BigInt64Array(shared), COMPLETED_REVISION, BigInt(writeRevision) - 1n);
    publishSqliteDatabaseAdmission(db, checkpointStateKey, shared);
    shared = getSqliteDatabaseAdmission(db, checkpointStateKey);
  }
  return shared ? new BigInt64Array(shared) : undefined;
}

export type SqliteWalMaintenance = {
  readonly health?: SqliteWalHealth;
  readonly checkpointObservedAtNs?: bigint;
  readonly checkpointSnapshot?: SqliteWalCheckpointSnapshot;
  checkpoint: () => boolean;
  maintainPeriodic?: (
    request: SqliteWalPeriodicRequest,
    admit?: (stage: "transaction" | "commit") => void,
    maintain?: () => void,
  ) => SqliteWalPeriodicResult;
  reclaimFreePages: (options?: SqliteWalReclamationOptions) => SqliteWalReclamationResult;
  inspectIdle?: () => "healthy" | "retire";
  stop: () => Promise<void>;
  close: (options?: { checkpointMode?: SqliteWalCheckpointMode }) => boolean;
};

export type SqliteWalMaintenanceOptions = SqliteWalCheckpointOptions & {
  autoCheckpointPages?: number;
  busyTimeoutMs?: number;
  checkpointIntervalMs?: number;
  checkpointMode?: SqliteWalCheckpointMode;
  runMaintenance?: (operation: () => boolean) => boolean;
  isScheduledMaintenanceSuspended?: () => boolean;
  /** Writer connections: run checkpoint-only ticks on the process checkpointer thread. */
  offThreadCheckpoint?: boolean;
};

export type SqliteConnectionPragmaOptions = SqliteWalMaintenanceOptions & {
  foreignKeys?: boolean;
  synchronous?: "NORMAL";
};

export function configureSqliteReadOnlyPragmas(db: DatabaseSync): void {
  db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;");
}

export function configureSqliteSnapshotPragmas(db: DatabaseSync): void {
  setSqliteBusyTimeout(db, 30_000);
  db.exec("PRAGMA trusted_schema = OFF; PRAGMA journal_mode = DELETE;");
}

function enableIncrementalAutoVacuumForFreshDatabase(db: DatabaseSync): void {
  const location = db.location();
  const schema = location
    ? peekSqliteDatabaseAdmissionForPath(location, schemaAdmission)
    : undefined;
  if (schema && (schema.userVersion > 0 || schema.tables.size > 0 || schema.views.size > 0)) {
    return;
  }
  const row = db.prepare("PRAGMA page_count").get() as { page_count?: unknown } | undefined;
  if (row?.page_count === 0) {
    db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
  }
}

export function configureSqlitePreSchemaPragmas(
  db: DatabaseSync,
  options: Pick<SqliteConnectionPragmaOptions, "busyTimeoutMs"> = {},
): void {
  if (options.busyTimeoutMs !== undefined) {
    setSqliteBusyTimeout(db, options.busyTimeoutMs);
  }
  enableIncrementalAutoVacuumForFreshDatabase(db);
}

function readJournalModeResult(row: unknown): string | null {
  if (!row || typeof row !== "object") {
    return null;
  }
  const record = row as Record<string, unknown>;
  const value = record.journal_mode ?? Object.values(record)[0];
  return typeof value === "string" ? value.toLowerCase() : null;
}

function hasInMemoryMainDatabase(db: DatabaseSync): boolean {
  const rows = db.prepare("PRAGMA database_list;").all() as Array<{
    file?: unknown;
    name?: unknown;
  }>;
  const main = rows.find((row) => row.name === "main");
  return main?.file === "";
}

function requireRollbackJournalMode(db: DatabaseSync, options: SqliteWalMaintenanceOptions): void {
  const row = db.prepare("PRAGMA journal_mode = DELETE;").get();
  const journalMode = readJournalModeResult(row);
  if (journalMode !== "delete") {
    const label = options.databaseLabel ?? "sqlite database";
    const location = options.databasePath ? ` at ${options.databasePath}` : "";
    const actual = journalMode ?? "unknown";
    throw new Error(
      `${label}${location} is on a network-backed volume but SQLite kept journal_mode=${actual}; refusing to continue with WAL on network storage.`,
    );
  }
}

export function enableSqliteWalJournalMode(
  db: DatabaseSync,
  retryTimeoutMs: number,
  options: SqliteWalMaintenanceOptions,
): boolean {
  const deadline = performance.now() + retryTimeoutMs;
  let restoreBusyTimeout = false;
  try {
    while (true) {
      try {
        const journalMode = readJournalModeResult(db.prepare("PRAGMA journal_mode = WAL;").get());
        if (journalMode === "wal") {
          return true;
        }
        if (journalMode === "memory" && hasInMemoryMainDatabase(db)) {
          return false;
        }
        const label = options.databaseLabel ?? "sqlite database";
        const location = options.databasePath ? ` at ${options.databasePath}` : "";
        throw new Error(
          `${label}${location} could not enable WAL; SQLite kept journal_mode=${journalMode ?? "unknown"}.`,
        );
      } catch (error) {
        const remainingMs = Math.max(0, deadline - performance.now());
        if (!isSqliteLockError(error) || remainingMs <= 0) {
          throw error;
        }
        if (!restoreBusyTimeout) {
          setSqliteBusyTimeout(db, 0);
          restoreBusyTimeout = true;
        }
        Atomics.wait(
          JOURNAL_MODE_RETRY_SLEEP,
          0,
          0,
          Math.min(JOURNAL_MODE_RETRY_INTERVAL_MS, remainingMs),
        );
      }
    }
  } finally {
    if (restoreBusyTimeout) {
      setSqliteBusyTimeout(db, retryTimeoutMs);
    }
  }
}

function enableMacosCheckpointFullfsync(db: DatabaseSync): void {
  if (process.platform !== "darwin") {
    return;
  }
  try {
    db.exec("PRAGMA checkpoint_fullfsync = 1;");
  } catch {}
}

function refuseUnsupportedFilesystem(options: SqliteWalMaintenanceOptions): never {
  const label = options.databaseLabel ?? "sqlite database";
  const location = options.databasePath ? ` at ${options.databasePath}` : "";
  throw new Error(
    `${label}${location} is on SSHFS, which cannot safely coordinate SQLite writes across mounts; refusing to open the database.`,
  );
}

export function configureSqliteWalMaintenance(
  db: DatabaseSync,
  options: SqliteWalMaintenanceOptions = {},
): SqliteWalMaintenance {
  return configureSqliteWalMaintenanceInternal(db, options);
}

function configureSqliteWalMaintenanceInternal(
  db: DatabaseSync,
  options: SqliteWalMaintenanceOptions = {},
  onJournalPolicyResolved?: (policy: ReturnType<typeof resolvePathJournalPolicy>) => void,
): SqliteWalMaintenance {
  const busyTimeoutMs = options.busyTimeoutMs ?? 0;
  if (options.busyTimeoutMs !== undefined) {
    setSqliteBusyTimeout(db, options.busyTimeoutMs);
  }
  const autoCheckpointPages = normalizeSqliteNonNegativeInteger(
    options.autoCheckpointPages ?? DEFAULT_SQLITE_WAL_AUTOCHECKPOINT_PAGES,
    "autoCheckpointPages",
  );
  const checkpointIntervalMs = normalizeSqliteNonNegativeInteger(
    options.checkpointIntervalMs ?? DEFAULT_SQLITE_WAL_CHECKPOINT_INTERVAL_MS,
    "checkpointIntervalMs",
  );
  const timerIntervalMs = Math.min(checkpointIntervalMs, MAX_TIMER_TIMEOUT_MS);
  const checkpointTickMs =
    checkpointIntervalMs > DEFAULT_SQLITE_WAL_CHECKPOINT_TICK_MS
      ? DEFAULT_SQLITE_WAL_CHECKPOINT_TICK_MS
      : 0;
  const checkpointMode = options.checkpointMode ?? "TRUNCATE";
  const periodicCheckpointMode = options.checkpointMode ?? "PASSIVE";
  const journalPolicy = options.databasePath
    ? resolvePathJournalPolicy(options.databasePath)
    : "wal";
  onJournalPolicyResolved?.(journalPolicy);
  if (journalPolicy === "unsupported") {
    refuseUnsupportedFilesystem(options);
  }
  if (journalPolicy === "rollback") {
    requireRollbackJournalMode(db, options);
  }
  if (journalPolicy === "rollback" || !enableSqliteWalJournalMode(db, busyTimeoutMs, options)) {
    return {
      checkpoint: () => true,
      reclaimFreePages: (reclaimOptions = {}) =>
        reclaimSqliteWalFreePages(db, () => true, reclaimOptions),
      stop: async () => {},
      close: () => true,
    };
  }
  enableMacosCheckpointFullfsync(db);
  // Off-thread writers never checkpoint on their own thread.
  const offThreadCheckpoint =
    options.offThreadCheckpoint === true &&
    options.databasePath !== undefined &&
    periodicCheckpointMode === "PASSIVE" &&
    !isSqliteWalWorkerMaintained(db);
  const checkpointer =
    offThreadCheckpoint && checkpointTickMs > 0 && options.databasePath
      ? connectSqliteWalCheckpointer(options.databasePath)
      : undefined;
  // Agent writers turn autocheckpoint off (#172009) so commits never run an inline
  // checkpoint; on btrfs a 64 MB one is a multi-second stall. That holds only while
  // the checkpointer owns their WAL. Where none serves (no checkpointer in this process,
  // or one unavailable until its retry), SQLite's default bound applies; the writer's
  // tick re-reads availability, so a recovered checkpointer restores the intended policy.
  const autoCheckpointPolicy = (): number =>
    offThreadCheckpoint && !checkpointer?.available()
      ? DEFAULT_SQLITE_WAL_AUTOCHECKPOINT_PAGES
      : autoCheckpointPages;
  let appliedAutoCheckpointPages = isSqliteWalWorkerMaintained(db) ? 0 : autoCheckpointPolicy();
  setSqliteWalAutoCheckpoint(db, appliedAutoCheckpointPages);
  db.exec(`PRAGMA journal_size_limit = ${DEFAULT_SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES};`);
  const tripwireDatabasePath =
    process.platform === "linux" && options.databasePath && fs.existsSync(options.databasePath)
      ? fs.realpathSync.native(options.databasePath)
      : undefined;
  let invalidated = false;
  let inspectingSidecars = false;
  let splitBrainDetectionEnabled = Boolean(tripwireDatabasePath);
  const checkpointOwner = createSqliteWalCheckpoint(
    db,
    options,
    DEFAULT_SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES,
  );
  const currentState = () => {
    const shared = getSqliteDatabaseAdmission(db, checkpointStateKey, { retainedOnly: true });
    return shared ? new BigInt64Array(shared) : undefined;
  };
  const runCheckpoint: typeof checkpointOwner.checkpoint = (mode, checkpointOptions) => {
    const completed = checkpointOwner.checkpoint(mode, checkpointOptions);
    // Never wait for another worker after SQLite has finished. A peer completion
    // can end a yield without marking a write revision clean for idle ticks.
    const state = completed ? currentState() : undefined;
    if (state) {
      Atomics.add(state, CHECKPOINT_COUNT, 1n);
    }
    return completed;
  };

  const runMaintenance = (operation: () => boolean): boolean => {
    if (invalidated || inspectingSidecars) {
      return false;
    }
    try {
      return options.runMaintenance ? options.runMaintenance(operation) : operation();
    } catch (error) {
      checkpointOwner.recordError(error);
      return false;
    }
  };
  const checkpoint = (): boolean => runMaintenance(() => runCheckpoint(checkpointMode));
  const reclaimFreePages = (
    reclaimOptions: SqliteWalReclamationOptions = {},
  ): SqliteWalReclamationResult => {
    let result: SqliteWalReclamationResult | undefined;
    let failure: { error: unknown } | undefined;
    runMaintenance(() => {
      try {
        result = reclaimSqliteWalFreePages(db, runCheckpoint, reclaimOptions);
        return result.checkpointCompleted;
      } catch (error) {
        failure = { error };
        throw error;
      }
    });
    if (failure) {
      throw failure.error;
    }
    if (!result) {
      if (invalidated) {
        throw new Error(
          "SQLite page reclamation is blocked by a sidecar mismatch; a new database connection is required.",
        );
      }
      if (inspectingSidecars) {
        throw new Error(
          "SQLite page reclamation is paused while WAL sidecars are being inspected; retry after inspection finishes.",
        );
      }
      throw new Error(
        "The SQLite WAL maintenance wrapper did not run page reclamation; retry when the wrapper allows maintenance.",
      );
    }
    return { ...result, checkpoint: checkpointOwner.snapshot };
  };

  const scope = maintenanceScheduler.scope();
  const maintenanceId = `sqlite-wal:${++nextMaintenanceId}`;
  let nextPageBudget = 0;
  let completedTickRevision: number | undefined;
  let localTickDeadline = 0;
  let yielded: { revision: number; checkpoints: bigint } | undefined;
  const deadline = (state: BigInt64Array | undefined) =>
    Math.max(localTickDeadline, state ? Number(Atomics.load(state, NEXT_PASSIVE_TICK_MS)) : 0);
  const maintainPeriodic = (
    request: SqliteWalPeriodicRequest,
    admit?: (stage: "transaction" | "commit") => void,
    maintain?: () => void,
    scheduled = false,
  ): SqliteWalPeriodicResult => {
    if (invalidated) {
      return { reclaimedPages: 0 };
    }
    if (request.checkpoint) {
      checkpointOwner.adopt(request.checkpoint);
    }
    let reclaimedPages = 0;
    const quiet = request.maxPages === 0;
    const checkpointOnly = quiet && request.checkpointMode === "PASSIVE";
    const isScheduled = scheduled || request.scheduled === true;
    const scheduledPassive = isScheduled && request.checkpointMode === "PASSIVE";
    const writeRevision =
      checkpointOnly || scheduledPassive ? readSqliteDatabaseWriteRevision(db) : undefined;
    const sharedState =
      writeRevision === undefined ? undefined : sharedCheckpointState(db, writeRevision);
    const completedBySibling =
      sharedState !== undefined &&
      Number(Atomics.load(sharedState, COMPLETED_REVISION)) === writeRevision;
    if (
      checkpointOnly &&
      writeRevision !== undefined &&
      (completedBySibling ||
        (writeRevision === completedTickRevision && checkpointOwner.health?.state === "complete"))
    ) {
      return {
        reclaimedPages: 0,
        checkpoint:
          checkpointOwner.health?.state === "complete" ? checkpointOwner.snapshot : undefined,
      };
    }
    // Recheck inside worker admission. The timer may have queued this tick
    // before a sibling finished checkpointing the same database.
    const isEmergency =
      request.emergency === true ||
      (checkpointOwner.health?.walBytes ?? 0) >= EMERGENCY_SQLITE_WAL_BYTES;
    const scheduledState = isScheduled ? sharedState : undefined;
    if (scheduledPassive && !isEmergency && (checkpointOnly || request.continuation === true)) {
      if (deadline(scheduledState) > performance.now()) {
        return { reclaimedPages: 0, deferred: true };
      }
      // A passive checkpoint can still block this worker on I/O during a sibling commit.
      // Retry at the next tick unless a checkpoint completed and new work arrived.
      if (
        checkpointOnly &&
        scheduledState &&
        writeRevision !== undefined &&
        yielded?.revision !== writeRevision &&
        readSqliteDatabaseWriteRevision(db, { requireSettled: true }) === undefined
      ) {
        const checkpoints = Atomics.load(scheduledState, CHECKPOINT_COUNT);
        if (yielded?.checkpoints !== checkpoints) {
          yielded = { revision: writeRevision, checkpoints };
          return { reclaimedPages: 0, deferred: true };
        }
      }
      yielded = undefined;
    }
    const runTickCheckpoint = (mode: SqliteWalCheckpointMode) => runCheckpoint(mode, { quiet });
    let deferred = false;
    let truncateDeferred = false;
    const completed = runMaintenance(() => {
      let checkpointed: boolean;
      let startedAt: number | undefined;
      const admitMaintenance = (stage: "transaction" | "commit") => {
        const waitingAt = startedAt === undefined ? undefined : performance.now();
        admit?.(stage);
        if (isScheduled) {
          const grantedAt = performance.now();
          startedAt =
            startedAt === undefined || waitingAt === undefined
              ? grantedAt
              : startedAt + (grantedAt - waitingAt);
        }
      };
      if (checkpointOnly) {
        admitMaintenance("transaction");
        checkpointed = runTickCheckpoint("PASSIVE");
      } else {
        const reclaimed = reclaimSqliteWalFreePages(db, runTickCheckpoint, {
          checkpointMode: request.checkpointMode,
          maxPages: request.maxPages,
          yieldAfterCheckpointMs:
            scheduledPassive && !isEmergency && request.continuation === true
              ? SLOW_SQLITE_WAL_CHECKPOINT_MS
              : undefined,
          beforeMutation: () => admitMaintenance("transaction"),
          onCommit: () => admitMaintenance("commit"),
        });
        checkpointed = reclaimed.checkpointCompleted;
        if (
          checkpointed &&
          reclaimed.freePagesBefore !== null &&
          reclaimed.remainingFreePages !== null
        ) {
          reclaimedPages = Math.min(
            reclaimed.vacuumPagesRequested,
            reclaimed.freePagesBefore - reclaimed.remainingFreePages,
          );
        }
      }
      const walBytes = checkpointOwner.health?.walBytes ?? 0;
      const slowBeforeTruncate =
        startedAt !== undefined && performance.now() - startedAt >= SLOW_SQLITE_WAL_CHECKPOINT_MS;
      if (
        checkpointed &&
        request.checkpointMode === "PASSIVE" &&
        checkpointOwner.health?.state === "complete" &&
        walBytes > DEFAULT_SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES
      ) {
        if (
          isScheduled &&
          !isEmergency &&
          slowBeforeTruncate &&
          walBytes < EMERGENCY_SQLITE_WAL_BYTES
        ) {
          deferred = true;
          truncateDeferred = true;
        } else {
          admitMaintenance("transaction");
          runWithSqliteBusyTimeout(db, 0, () => runTickCheckpoint("TRUNCATE"));
        }
      }
      if (startedAt !== undefined) {
        const finishedAt = performance.now();
        const elapsedMs = finishedAt - startedAt;
        if (elapsedMs >= SLOW_SQLITE_WAL_CHECKPOINT_MS) {
          deferred = true;
          const delayMs = Math.min(
            MAX_SQLITE_WAL_CHECKPOINT_TICK_MS,
            Math.max(checkpointTickMs, Math.round(elapsedMs * 20)),
          );
          const until = Math.ceil(finishedAt + delayMs);
          const backoffState = scheduledState ?? currentState();
          if (backoffState) {
            Atomics.store(backoffState, NEXT_PASSIVE_TICK_MS, BigInt(until));
          } else {
            localTickDeadline = until;
          }
        }
      }
      if (checkpointed && request.maxPages > 0 && !request.continuation && !deferred) {
        try {
          maintain?.();
        } catch (error) {
          if (!isSqliteLockError(error)) {
            throw error;
          }
        }
      }
      return checkpointed;
    });
    completedTickRevision =
      checkpointOnly &&
      completed &&
      !truncateDeferred &&
      checkpointOwner.health?.state === "complete"
        ? writeRevision
        : undefined;
    if (sharedState && completedTickRevision !== undefined) {
      Atomics.store(sharedState, COMPLETED_REVISION, BigInt(completedTickRevision));
    }
    return {
      reclaimedPages,
      checkpoint: checkpointOwner.snapshot,
      ...(deferred ? { deferred: true } : {}),
    };
  };
  let stopCheckpointTick: (() => void) | undefined;
  const maintain = createSqliteWalMaintenanceScheduler(
    db,
    (request) => maintainPeriodic(request, undefined, undefined, true),
    (maxPages) =>
      timerIntervalMs > 0 &&
      !scope.signal.aborted &&
      !invalidated &&
      !inspectingSidecars &&
      !options.isScheduledMaintenanceSuspended?.()
        ? {
            maxPages,
            scheduled: true,
            checkpointMode: periodicCheckpointMode,
            checkpoint: checkpointOwner.snapshot,
          }
        : undefined,
    checkpointOwner.adopt,
    (error) => checkpointOwner.recordError(error),
    () => {
      const budget = nextPageBudget;
      nextPageBudget = 0;
      return budget;
    },
    () => stopCheckpointTick?.(),
  );
  const schedule = (phase: string, intervalMs: number, run: () => Promise<void>) =>
    runInDetachedAsyncContext(() =>
      scope.schedule({
        id: `${maintenanceId}:${phase}`,
        delayMs:
          phase === "periodic" && options.checkpointIntervalMs === undefined
            ? intervalMs + Math.floor(Math.random() * intervalMs)
            : intervalMs,
        everyMs: intervalMs,
        run,
      }),
    );
  if (timerIntervalMs > 0) {
    schedule("periodic", timerIntervalMs, async () => {
      if (tripwireDatabasePath && splitBrainDetectionEnabled) {
        inspectingSidecars = true;
        const releaseInspection = registerNodeSqliteDisposeGuard(db, () => {
          throw new Error(
            "SQLite WAL inspection is pending; await maintenance.stop() before close",
          );
        });
        try {
          let splitBrain: SqliteWalSplitBrainEvent | undefined;
          try {
            splitBrain = await detectSqliteWalSplitBrain(tripwireDatabasePath);
          } catch (error) {
            splitBrainDetectionEnabled = false;
            log.warn("SQLite WAL split-brain detection disabled", {
              databaseLabel: options.databaseLabel,
              databasePath: tripwireDatabasePath,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          if (splitBrain) {
            invalidated = true;
            scope.beginClose();
            terminateForSqliteWalSplitBrain(splitBrain, options.databaseLabel);
          }
        } finally {
          releaseInspection();
          inspectingSidecars = false;
        }
        if (scope.signal.aborted) {
          return;
        }
      }
      nextPageBudget = 512;
      return maintain();
    });
  }
  if (checkpointer) {
    let missed = false;
    registerSqliteWalCheckpointDelegate(db, async (request) => {
      const pages = autoCheckpointPolicy();
      if (pages !== appliedAutoCheckpointPages) {
        setSqliteWalAutoCheckpoint(db, pages);
        appliedAutoCheckpointPages = pages;
      }
      if (!checkpointer.available()) {
        // The server already warned about the failed start; SQLite bounds the WAL meanwhile.
        return undefined;
      }
      const revision = readSqliteDatabaseWriteRevision(db);
      const state = revision === undefined ? undefined : sharedCheckpointState(db, revision);
      if (state && Number(Atomics.load(state, COMPLETED_REVISION)) === revision) {
        return { reclaimedPages: 0, checkpoint: checkpointOwner.snapshot };
      }
      // The owner's maintenance gate (access checks, sidecar inspection) still decides.
      if (!runMaintenance(() => true)) {
        return { reclaimedPages: 0, deferred: true };
      }
      const result = await checkpointer.checkpoint(request);
      if (!result) {
        if (!missed) {
          log.warn("SQLite WAL checkpointer did not run a checkpoint; the next tick retries", {
            databaseLabel: options.databaseLabel,
            databasePath: options.databasePath,
          });
        }
        missed = true;
        return undefined;
      }
      missed = false;
      if (result.checkpoint) {
        checkpointOwner.adopt(result.checkpoint);
        if (result.checkpoint.health.state === "error") {
          options.onCheckpointError?.(
            new Error(result.checkpoint.health.error ?? "SQLite WAL checkpoint failed"),
          );
        }
      }
      if (
        state &&
        revision !== undefined &&
        !result.deferred &&
        result.checkpoint?.health.state === "complete"
      ) {
        Atomics.store(state, COMPLETED_REVISION, BigInt(revision));
        Atomics.add(state, CHECKPOINT_COUNT, 1n);
      }
      return result;
    });
  }
  if (
    checkpointTickMs > 0 &&
    !isSqliteWalWorkerMaintained(db) &&
    (!offThreadCheckpoint || checkpointer)
  ) {
    let stopped = false;
    let tick: GatewayScheduledJob | undefined;
    let delayedUntil = 0;
    const cancelTick = () => {
      tick?.cancel();
      tick = undefined;
      delayedUntil = 0;
    };
    const armTick = (until = 0) => {
      if (!stopped && !tick && !scope.signal.aborted && !invalidated) {
        delayedUntil = until;
        const delayMs = until
          ? Math.max(1, Math.ceil(until - performance.now()))
          : checkpointTickMs;
        tick = runInDetachedAsyncContext(() =>
          scope.schedule({
            id: `${maintenanceId}:tick`,
            delayMs,
            run: runTick,
          }),
        );
      }
    };
    const onWrite = () => {
      if (tick && !delayedUntil) {
        return;
      }
      const until = deadline(currentState());
      if (tick) {
        if (until >= delayedUntil) {
          return;
        }
        cancelTick();
      }
      armTick(until > performance.now() + checkpointTickMs ? until : 0);
    };
    const parkOrDelayTick = (state: BigInt64Array | undefined, revision: number | undefined) => {
      if (
        unregisterWrites &&
        state &&
        Number(Atomics.load(state, COMPLETED_REVISION)) === revision
      ) {
        cancelTick();
        return true;
      }
      const until = deadline(state);
      if (until <= performance.now()) {
        return false;
      }
      cancelTick();
      armTick(until);
      return true;
    };
    const runTick = async () => {
      tick = undefined;
      delayedUntil = 0;
      // Avoid queueing worker maintenance when the local admission is current.
      // The admitted operation still checks for a concurrent checkpoint.
      const pending = currentState();
      if (parkOrDelayTick(pending, pending && readSqliteDatabaseWriteRevision(db))) {
        return;
      }
      await maintain();
      if (stopped) {
        return;
      }
      const revision = readSqliteDatabaseWriteRevision(db);
      const tickState = revision === undefined ? undefined : sharedCheckpointState(db, revision);
      if (!parkOrDelayTick(tickState, revision)) {
        armTick();
      }
    };
    const unregisterWrites =
      periodicCheckpointMode === "PASSIVE" ? onSqliteDatabaseWriteSettled(db, onWrite) : undefined;
    if (periodicCheckpointMode === "PASSIVE") {
      stopCheckpointTick = () => {
        stopped = true;
        unregisterWrites?.();
        cancelTick();
      };
      armTick();
    } else {
      stopCheckpointTick = schedule("tick", checkpointTickMs, maintain).cancel;
    }
  }
  const beginClose = () => {
    stopCheckpointTick?.();
    runInDetachedAsyncContext(() => scope.beginClose());
    return cancelSqliteWalWriteAdmission(db);
  };

  return {
    get health() {
      return checkpointOwner.health;
    },
    get checkpointObservedAtNs() {
      return checkpointOwner.observedAtNs;
    },
    get checkpointSnapshot() {
      return checkpointOwner.snapshot;
    },
    checkpoint,
    maintainPeriodic,
    reclaimFreePages,
    inspectIdle: () => (runMaintenance(checkpointOwner.inspectIdle) ? "healthy" : "retire"),
    stop: async () => {
      try {
        await beginClose();
      } finally {
        await runInDetachedAsyncContext(() => scope.stop());
        // Requests from this thread are served in order, so a running checkpoint finishes first.
        await checkpointer?.release();
      }
    },
    close: (closeOptions) => {
      void beginClose();
      void checkpointer?.release();
      if (invalidated || isSqliteWalWorkerMaintained(db)) {
        return false;
      }
      return runMaintenance(() => runCheckpoint(closeOptions?.checkpointMode ?? checkpointMode));
    },
  };
}

export function configureSqliteConnectionPragmas(
  db: DatabaseSync,
  options: SqliteConnectionPragmaOptions = {},
): SqliteWalMaintenance {
  const { foreignKeys, synchronous, ...walOptions } = options;
  let resolvedJournalPolicy: ReturnType<typeof resolvePathJournalPolicy> | undefined;
  const maintenance = configureSqliteWalMaintenanceInternal(db, walOptions, (policy) => {
    resolvedJournalPolicy = policy;
  });
  try {
    if (synchronous) {
      db.exec(`PRAGMA synchronous = ${synchronous};`);
    }
    if (foreignKeys) {
      db.exec("PRAGMA foreign_keys = ON;");
    }
    applySqlitePerformancePragmas(db, {
      databasePath: walOptions.databasePath,
      journalPolicy: resolvedJournalPolicy,
    });
    return maintenance;
  } catch (error) {
    try {
      maintenance.close();
    } catch (closeError) {
      throw createSqliteLifecycleAggregateError(
        [error, closeError],
        "SQLite connection pragma configuration and WAL maintenance cleanup both failed.",
        error,
      );
    }
    throw error;
  }
}
