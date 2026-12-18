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
const GIB = 1024 ** 3;
const MEDIUM_HOST_MEMORY_BYTES = 8 * GIB;
const LARGE_HOST_MEMORY_BYTES = 64 * GIB;
const MEDIUM_SQLITE_CACHE_KIB = 16_384;
const LARGE_SQLITE_CACHE_KIB = 65_536;
const MEDIUM_SQLITE_MMAP_BYTES = 256 * 1024 * 1024;
const LARGE_SQLITE_MMAP_BYTES = 2 * GIB;
const MAX_CACHED_JOURNAL_POLICIES = 64;
const cachedJournalPolicies = new Map<string, ReturnType<typeof resolvePathJournalPolicy>>();

function rememberJournalPolicy(
  databasePath: string,
  policy: ReturnType<typeof resolvePathJournalPolicy>,
): void {
  if (cachedJournalPolicies.size >= MAX_CACHED_JOURNAL_POLICIES) {
    const oldest = cachedJournalPolicies.keys().next().value;
    if (oldest !== undefined) {
      cachedJournalPolicies.delete(oldest);
    }
  }
  cachedJournalPolicies.set(databasePath, policy);
}

export function resolveSqlitePerformancePragmas(options?: {
  databasePath?: string;
  journalPolicy?: ReturnType<typeof resolvePathJournalPolicy>;
  platform?: NodeJS.Platform;
  totalMemoryBytes?: number;
  constrainedMemoryBytes?: number;
}): { cacheSizeKiB?: number; mmapSizeBytes?: number } {
  const databasePath = options?.databasePath;
  if (!databasePath || databasePath === ":memory:") {
    return {};
  }
  const total = options?.totalMemoryBytes ?? os.totalmem();
  const constrained = options?.constrainedMemoryBytes ?? readProcessMemoryLimitBytes();
  const effectiveBytes = constrained > 0 ? Math.min(total, constrained) : total;
  if (effectiveBytes < MEDIUM_HOST_MEMORY_BYTES) {
    return {};
  }
  const isLarge = effectiveBytes >= LARGE_HOST_MEMORY_BYTES;
  const platform = options?.platform ?? process.platform;
  const journalPolicy = options?.journalPolicy ?? cachedJournalPolicies.get(databasePath);
  const allowMmap = platform !== "win32" && journalPolicy === "wal";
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
    // sqlite-allow-raw -- Connection-local page cache size scaled to host RAM.
    db.exec(`PRAGMA cache_size = -${pragmas.cacheSizeKiB};`);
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

const completedCheckpointKey: SqliteDatabaseAdmissionKey<SharedArrayBuffer> = {
  name: "sqlite-wal-completed-write-revision",
  read: (value) =>
    value instanceof SharedArrayBuffer && value.byteLength === Int32Array.BYTES_PER_ELEMENT
      ? value
      : undefined,
};

function sharedCompletedCheckpoint(
  db: DatabaseSync,
  writeRevision: number,
): Int32Array | undefined {
  let shared = getSqliteDatabaseAdmission(db, completedCheckpointKey);
  if (!shared) {
    shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    Atomics.store(new Int32Array(shared), 0, (writeRevision - 1) | 0);
    publishSqliteDatabaseAdmission(db, completedCheckpointKey, shared);
    shared = getSqliteDatabaseAdmission(db, completedCheckpointKey);
  }
  return shared ? new Int32Array(shared) : undefined;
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
  onJournalPolicyResolved?: (policy: ReturnType<typeof resolvePathJournalPolicy>) => void;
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
  if (options.databasePath) {
    rememberJournalPolicy(options.databasePath, journalPolicy);
  }
  options.onJournalPolicyResolved?.(journalPolicy);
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
  setSqliteWalAutoCheckpoint(db, isSqliteWalWorkerMaintained(db) ? 0 : autoCheckpointPages);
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
  const runCheckpoint = checkpointOwner.checkpoint;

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
  const maintainPeriodic = (
    request: SqliteWalPeriodicRequest,
    admit?: (stage: "transaction" | "commit") => void,
    maintain?: () => void,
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
    const writeRevision = checkpointOnly ? readSqliteDatabaseWriteRevision(db) : undefined;
    const sharedCompletion =
      writeRevision === undefined ? undefined : sharedCompletedCheckpoint(db, writeRevision);
    const completedBySibling =
      sharedCompletion !== undefined && Atomics.load(sharedCompletion, 0) === writeRevision;
    if (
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
    const runTickCheckpoint = (mode: SqliteWalCheckpointMode) =>
      checkpointOwner.checkpoint(mode, { quiet });
    const completed = runMaintenance(() => {
      let checkpointed: boolean;
      if (checkpointOnly) {
        admit?.("transaction");
        checkpointed = runTickCheckpoint("PASSIVE");
      } else {
        const reclaimed = reclaimSqliteWalFreePages(db, runTickCheckpoint, {
          checkpointMode: request.checkpointMode,
          maxPages: request.maxPages,
          beforeMutation: () => admit?.("transaction"),
          onCommit: () => admit?.("commit"),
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
      if (
        checkpointed &&
        request.checkpointMode === "PASSIVE" &&
        checkpointOwner.health?.state === "complete" &&
        (checkpointOwner.health?.walBytes ?? 0) > DEFAULT_SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES
      ) {
        admit?.("transaction");
        runWithSqliteBusyTimeout(db, 0, () => runTickCheckpoint("TRUNCATE"));
      }
      if (checkpointed && request.maxPages > 0 && !request.continuation) {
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
      completed && checkpointOwner.health?.state === "complete" ? writeRevision : undefined;
    if (sharedCompletion && completedTickRevision !== undefined) {
      Atomics.store(sharedCompletion, 0, completedTickRevision);
    }
    return { reclaimedPages, checkpoint: checkpointOwner.snapshot };
  };
  let stopCheckpointTick: (() => void) | undefined;
  const maintain = createSqliteWalMaintenanceScheduler(
    db,
    maintainPeriodic,
    (maxPages) =>
      timerIntervalMs > 0 &&
      !scope.signal.aborted &&
      !invalidated &&
      !inspectingSidecars &&
      !options.isScheduledMaintenanceSuspended?.()
        ? { maxPages, checkpointMode: periodicCheckpointMode, checkpoint: checkpointOwner.snapshot }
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
  if (checkpointTickMs > 0 && !isSqliteWalWorkerMaintained(db)) {
    let stopped = false;
    let tick: GatewayScheduledJob | undefined;
    const cancelTick = () => {
      tick?.cancel();
      tick = undefined;
    };
    let nextTickDelayMs = checkpointTickMs;
    const armTick = () => {
      if (!stopped && !tick && !scope.signal.aborted && !invalidated) {
        const delayMs = nextTickDelayMs;
        tick = runInDetachedAsyncContext(() =>
          scope.schedule({
            id: `${maintenanceId}:tick`,
            delayMs,
            run: runTick,
          }),
        );
      }
    };
    const runTick = async () => {
      tick = undefined;
      const startedAt = performance.now();
      await maintain();
      if (stopped) {
        return;
      }
      const elapsedMs = performance.now() - startedAt;
      nextTickDelayMs =
        elapsedMs >= SLOW_SQLITE_WAL_CHECKPOINT_MS
          ? Math.min(
              MAX_SQLITE_WAL_CHECKPOINT_TICK_MS,
              Math.max(checkpointTickMs, Math.round(elapsedMs * 20)),
            )
          : checkpointTickMs;
      const revision = readSqliteDatabaseWriteRevision(db);
      const completed =
        revision === undefined ? undefined : sharedCompletedCheckpoint(db, revision);
      if (completed && Atomics.load(completed, 0) === revision) {
        cancelTick();
      } else {
        armTick();
      }
    };
    const unregisterWrites =
      periodicCheckpointMode === "PASSIVE" ? onSqliteDatabaseWriteSettled(db, armTick) : undefined;
    if (unregisterWrites) {
      stopCheckpointTick = () => {
        stopped = true;
        unregisterWrites();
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
      }
    },
    close: (closeOptions) => {
      void beginClose();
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
  const maintenance = configureSqliteWalMaintenance(db, {
    ...walOptions,
    onJournalPolicyResolved: (policy) => {
      resolvedJournalPolicy = policy;
      walOptions.onJournalPolicyResolved?.(policy);
    },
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
