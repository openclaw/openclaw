import fs from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { hasErrnoCode } from "./errno.js";
import { GatewayScheduler, type GatewayScheduledJob } from "./gateway-scheduler.js";
import { readProcessMemoryLimitBytes } from "./host-memory.js";
import { registerNodeSqliteDisposeGuard } from "./kysely-sync-cache-state.js";
import { readProcessTimeMs } from "./process-clock.js";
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
import { observeSqliteNativeClose } from "./sqlite-native-observer.js";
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
  detectSqliteWalSplitBrainSync,
  isSqliteWalProcfsRestricted,
  terminateForSqliteWalSplitBrain,
  type SqliteWalSplitBrainEvent,
} from "./sqlite-wal-split-brain.js";
import {
  cancelSqliteWalWriteAdmission,
  createSqliteWalMaintenanceScheduler,
  DEFAULT_SQLITE_WAL_AUTOCHECKPOINT_PAGES,
  isSqliteWalWorkerMaintained,
  setSqliteWalAutoCheckpoint,
  type DeferredMaintenance,
  type SqliteWalPeriodicRequest,
  type SqliteWalPeriodicResult,
  type SqliteWalScan,
  type SqliteWalTickRequest,
  type SqliteWalTickResult,
  type SqliteWalWriteAdmission,
} from "./sqlite-wal-write-admission.js";

export type { SqliteWalHealth } from "./sqlite-wal-checkpoint.js";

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

type SqliteWalInspection = "periodic" | "writeback";

function isDatabaseFileMissing(databasePath: string): boolean {
  try {
    return fs.statSync(databasePath, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

export function guardSqliteWalWriteback(
  db: DatabaseSync,
  options: Pick<SqliteWalMaintenanceOptions, "databasePath" | "databaseLabel">,
  inspection: SqliteWalInspection = "writeback",
  onMismatch?: () => void,
) {
  const databasePath =
    process.platform === "linux" && options.databasePath && fs.existsSync(options.databasePath)
      ? fs.realpathSync.native(options.databasePath)
      : undefined;
  let scheduledScanEnabled = Boolean(databasePath);
  let fullScan: Exclude<SqliteWalScan, "short"> | undefined;
  let invalidated = false;
  const handleScanFailure = (error: unknown, mode: "scheduled" | "sync") => {
    const disable =
      mode === "scheduled" && (inspection === "periodic" || isSqliteWalProcfsRestricted(error));
    if (disable) {
      scheduledScanEnabled = false;
    }
    const message = disable
      ? "SQLite WAL scheduled sidecar inspection disabled"
      : "SQLite WAL sidecar inspection failed";
    log.warn(message, {
      databaseLabel: options.databaseLabel,
      databasePath,
      error: error instanceof Error ? error.message : String(error),
    });
  };
  const contain = (event: SqliteWalSplitBrainEvent | undefined) => {
    if (event) {
      invalidated = true;
      onMismatch?.();
      terminateForSqliteWalSplitBrain(event, options.databaseLabel);
    }
  };
  const check = (onBlocked?: (error: unknown) => void, closing = false) => {
    // A denied periodic scan cannot tell us whether procfs is readable at close.
    if (inspection === "periodic" || !databasePath || invalidated || !db.isOpen) {
      return true;
    }
    let event: SqliteWalSplitBrainEvent | undefined;
    try {
      event = detectSqliteWalSplitBrainSync(databasePath);
    } catch (error) {
      // A lease can arrive mid-scan. If its fresh probe fails, the outstanding
      // observation must settle before SQLite may write back.
      if (fullScan) {
        if (onBlocked) {
          onBlocked(error);
          return false;
        }
        throw error;
      }
      handleScanFailure(error, "sync");
    }
    // SQLite neither checkpoints nor deletes sidecars when it closes a database
    // whose main file has left its path, so this close cannot write stale pages.
    if (closing && event && isDatabaseFileMissing(databasePath)) {
      return false;
    }
    contain(event);
    return true;
  };
  const requireSettled = () => {
    if (fullScan) {
      throw new Error("SQLite WAL inspection is pending; await maintenance.stop() before close");
    }
  };
  if (databasePath && inspection === "writeback") {
    // Preflight must veto a pending inspection before dependents are released.
    // Only native disposal can checkpoint here, even on a delegated handle.
    registerNodeSqliteDisposeGuard(db, (phase) => {
      requireSettled();
      if (phase === "native") {
        check(undefined, true);
      }
    });
  }
  return {
    check,
    checkBeforeClose: () => check(undefined, true),
    get scheduledScanEnabled() {
      return scheduledScanEnabled;
    },
    get closeBlocked() {
      return fullScan !== undefined;
    },
    get maintenancePaused() {
      return fullScan === "full";
    },
    get invalidated() {
      return invalidated;
    },
    inspect: async (scan: SqliteWalScan) => {
      if (!scheduledScanEnabled || !databasePath || invalidated || !db.isOpen) {
        return false;
      }
      // Both full scans protect native close. A worker may still flush under
      // its write lease after a fresh check. Short ticks never block retirement.
      const release =
        inspection === "periodic" ? registerNodeSqliteDisposeGuard(db, requireSettled) : undefined;
      if (scan !== "short") {
        fullScan = scan;
      }
      try {
        let event: SqliteWalSplitBrainEvent | undefined;
        try {
          event = await detectSqliteWalSplitBrain(databasePath);
        } catch (error) {
          if (!hasErrnoCode(error, "ENOENT")) {
            handleScanFailure(error, "scheduled");
          }
          return false;
        }
        if (!db.isOpen) {
          return false;
        }
        contain(event);
        return true;
      } finally {
        release?.();
        if (scan !== "short") {
          fullScan = undefined;
        }
      }
    },
  };
}

export function checkpointAgentWalTick(
  db: DatabaseSync,
  input: SqliteWalTickRequest,
  inspect: () => void,
): SqliteWalTickResult {
  enableMacosCheckpointFullfsync(db);
  const owner = createSqliteWalCheckpoint(
    db,
    { databasePath: input.identity.canonicalPath },
    DEFAULT_SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES,
  );
  if (input.checkpoint) {
    owner.adopt(input.checkpoint);
  }
  inspect();
  const start = readProcessTimeMs();
  owner.checkpoint("PASSIVE", { quiet: true });
  const elapsedMs = readProcessTimeMs() - start;
  const checkpoint = owner.snapshot;
  if (!checkpoint) {
    throw new Error("SQLite checkpoint returned no observation");
  }
  return { checkpoint, elapsedMs };
}

export function configureSqliteWalMaintenance(
  db: DatabaseSync,
  options: SqliteWalMaintenanceOptions = {},
): SqliteWalMaintenance {
  return configureSqliteWalMaintenanceInternal(db, options, "periodic");
}

// The plugin and memory SDKs share the generic constructors. A plugin checkpoint
// or close must not acquire the process-wide stop policy of a state database.
export function configureStateSqliteWalMaintenance(
  db: DatabaseSync,
  options: SqliteWalMaintenanceOptions = {},
): SqliteWalMaintenance {
  return configureSqliteWalMaintenanceInternal(db, options, "writeback");
}

function configureSqliteWalMaintenanceInternal(
  db: DatabaseSync,
  options: SqliteWalMaintenanceOptions,
  inspection: SqliteWalInspection,
  onJournalPolicyResolved?: (policy: ReturnType<typeof resolvePathJournalPolicy>) => void,
  workerIdentity?: SqliteWalTickRequest["identity"],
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
  setSqliteWalAutoCheckpoint(db, isSqliteWalWorkerMaintained(db) ? 0 : autoCheckpointPages);
  db.exec(`PRAGMA journal_size_limit = ${DEFAULT_SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES};`);
  const scope = maintenanceScheduler.scope();
  const sidecars = guardSqliteWalWriteback(db, options, inspection, () => scope.beginClose());
  const checkpointOwner = createSqliteWalCheckpoint(
    db,
    options,
    DEFAULT_SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES,
  );
  const currentState = () => {
    const shared = getSqliteDatabaseAdmission(db, checkpointStateKey, { retainedOnly: true });
    return shared ? new BigInt64Array(shared) : undefined;
  };
  const runInspectedCheckpoint = (
    mode: SqliteWalCheckpointMode,
    checkpointOptions?: { quiet?: boolean },
  ) => {
    const completed = checkpointOwner.checkpoint(mode, checkpointOptions);
    // Never wait for another worker after SQLite has finished. A peer completion
    // can end a yield without marking a write revision clean for idle ticks.
    const state = completed ? currentState() : undefined;
    if (state) {
      Atomics.add(state, CHECKPOINT_COUNT, 1n);
    }
    return completed;
  };

  const runCheckpoint = (mode: SqliteWalCheckpointMode) => {
    sidecars.check();
    return runInspectedCheckpoint(mode);
  };

  const runMaintenance = (operation: () => boolean): boolean => {
    if (sidecars.invalidated || sidecars.maintenancePaused) {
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
        result = reclaimSqliteWalFreePages(
          db,
          runInspectedCheckpoint,
          reclaimOptions,
          sidecars.check,
        );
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
      if (sidecars.invalidated) {
        throw new Error(
          "SQLite page reclamation is blocked by a sidecar mismatch; a new database connection is required.",
        );
      }
      if (sidecars.maintenancePaused) {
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

  const maintenanceId = `sqlite-wal:${++nextMaintenanceId}`;
  let completedTickRevision: number | undefined;
  let localTickDeadline = 0;
  let yielded: { revision: number; checkpoints: bigint } | undefined;
  const deadline = (state: BigInt64Array | undefined) =>
    Math.max(localTickDeadline, state ? Number(Atomics.load(state, NEXT_PASSIVE_TICK_MS)) : 0);
  const preparePeriodic = (
    request: SqliteWalPeriodicRequest,
    phase: "grant" | "checkpoint" = "checkpoint",
  ) => {
    if (sidecars.invalidated) {
      return { skipped: { reclaimedPages: 0 } };
    }
    if (request.checkpoint) {
      checkpointOwner.adopt(request.checkpoint);
    }
    const quiet = request.maxPages === 0;
    const checkpointOnly = quiet && request.checkpointMode === "PASSIVE";
    const isScheduled = request.scheduled === true;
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
        skipped: {
          reclaimedPages: 0,
          checkpoint:
            checkpointOwner.health?.state === "complete" ? checkpointOwner.snapshot : undefined,
        },
      };
    }
    // Recheck inside worker admission. The timer may have queued this tick
    // before a sibling finished checkpointing the same database.
    const isEmergency =
      request.emergency === true ||
      (checkpointOwner.health?.walBytes ?? 0) >= EMERGENCY_SQLITE_WAL_BYTES;
    const scheduledState = isScheduled ? sharedState : undefined;
    if (scheduledPassive && !isEmergency && (checkpointOnly || request.continuation === true)) {
      if (deadline(scheduledState) > readProcessTimeMs()) {
        return { skipped: { reclaimedPages: 0, deferred: true } };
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
          return { skipped: { reclaimedPages: 0, deferred: true } };
        }
      }
      // A deferred grant still has to enter the checkpoint worker. Preserve
      // the previous yield until that worker can actually start the copy.
      if (phase === "checkpoint") {
        yielded = undefined;
      }
    }
    return {
      quiet,
      checkpointOnly,
      isScheduled,
      scheduledPassive,
      writeRevision,
      sharedState,
      scheduledState,
      isEmergency,
    };
  };
  const canSchedule = () =>
    timerIntervalMs > 0 &&
    !scope.signal.aborted &&
    !sidecars.invalidated &&
    !sidecars.maintenancePaused &&
    !options.isScheduledMaintenanceSuspended?.();
  const runWorkerTick = async (
    request: SqliteWalPeriodicRequest,
    identity: SqliteWalTickRequest["identity"],
    admit?: SqliteWalWriteAdmission,
  ) => {
    const { runWalTick } = await import("./sqlite-wal-tick.js");
    let plan: ReturnType<typeof preparePeriodic> | undefined;
    const result = await runWalTick(scope.signal, () => {
      if (!db.isOpen || !canSchedule() || isSqliteWalWorkerMaintained(db)) {
        return undefined;
      }
      plan = preparePeriodic(request);
      if (plan.skipped || !plan.checkpointOnly) {
        return undefined;
      }
      return { identity, checkpoint: checkpointOwner.snapshot };
    });
    if (!result || !plan || !db.isOpen) {
      return;
    }
    const { recycle } = maintainPeriodic(request, undefined, undefined, false, {
      plan,
      result,
      deferred: Boolean(admit),
    });
    if (admit && recycle) {
      await admit(recycle);
    }
  };
  const maintainPeriodic = (
    request: SqliteWalPeriodicRequest,
    admit?: (stage: "transaction" | "commit") => void,
    maintain?: () => void,
    inspected: boolean | "lease" = false,
    worker?: {
      plan: ReturnType<typeof preparePeriodic>;
      result: SqliteWalTickResult;
      deferred: boolean;
    },
  ): SqliteWalPeriodicResult & { recycle?: DeferredMaintenance } => {
    const plan = worker?.plan ?? preparePeriodic(request);
    if (plan.skipped) {
      return plan.skipped;
    }
    const {
      quiet,
      checkpointOnly,
      isScheduled,
      scheduledPassive,
      writeRevision,
      sharedState,
      scheduledState,
      isEmergency,
    } = plan;
    let reclaimedPages = 0;
    let deferred = false;
    let plannerStatisticsDeferred = false;
    let truncateDeferred = false;
    let recycle: DeferredMaintenance | undefined;
    const recordCompletion = (completed: boolean) => {
      completedTickRevision =
        checkpointOnly && completed && checkpointOwner.health?.state === "complete"
          ? writeRevision
          : undefined;
      if (sharedState && completedTickRevision !== undefined) {
        Atomics.store(sharedState, COMPLETED_REVISION, BigInt(completedTickRevision));
      }
    };
    const completed = runMaintenance(() => {
      let checkpointed: boolean;
      let startedAt: number | undefined;
      // Only charge SQLite work to backoff. A slow admission or descriptor scan
      // says nothing about the cost of the checkpoint or its next TRUNCATE.
      const excludeWait = (wait: () => void) => {
        const waitingAt = startedAt === undefined ? undefined : readProcessTimeMs();
        wait();
        if (isScheduled) {
          const grantedAt = readProcessTimeMs();
          startedAt =
            startedAt === undefined || waitingAt === undefined
              ? grantedAt
              : startedAt + (grantedAt - waitingAt);
        }
      };
      const admitMaintenance = (stage: "transaction" | "commit") =>
        excludeWait(() => admit?.(stage));
      let leaseChecked = inspected === "lease";
      const beforeCheckpoint = () => {
        // Only the first checkpoint may reuse the synchronous admission probe.
        if (inspected !== true && !leaseChecked) {
          excludeWait(sidecars.check);
        }
        leaseChecked = false;
      };
      const runTickCheckpoint = (mode: SqliteWalCheckpointMode) =>
        runInspectedCheckpoint(mode, { quiet });
      if (worker) {
        const { checkpoint: passive, elapsedMs } = worker.result;
        checkpointOwner.adopt(passive);
        checkpointed = passive.health.state === "complete";
        if (checkpointed && sharedState) {
          Atomics.add(sharedState, CHECKPOINT_COUNT, 1n);
        }
        startedAt = readProcessTimeMs() - elapsedMs;
      } else if (checkpointOnly) {
        admitMaintenance("transaction");
        beforeCheckpoint();
        checkpointed = runTickCheckpoint("PASSIVE");
      } else {
        const reclaimed = reclaimSqliteWalFreePages(
          db,
          runTickCheckpoint,
          {
            checkpointMode: request.checkpointMode,
            maxPages: request.maxPages,
            yieldAfterCheckpointMs:
              scheduledPassive && !isEmergency && request.continuation === true
                ? SLOW_SQLITE_WAL_CHECKPOINT_MS
                : undefined,
            beforeMutation: () => admitMaintenance("transaction"),
            onCommit: () => admitMaintenance("commit"),
          },
          beforeCheckpoint,
        );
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
      const recordBackoff = () => {
        if (startedAt !== undefined) {
          const finishedAt = readProcessTimeMs();
          const elapsedMs = finishedAt - startedAt;
          if (elapsedMs >= SLOW_SQLITE_WAL_CHECKPOINT_MS) {
            deferred = true;
            const delayMs = Math.min(
              MAX_SQLITE_WAL_CHECKPOINT_TICK_MS,
              Math.max(checkpointTickMs, Math.round(elapsedMs * 20)),
            );
            const backoffState = scheduledState ?? currentState();
            const until = Math.max(deadline(backoffState), Math.ceil(finishedAt + delayMs));
            if (backoffState) {
              Atomics.store(backoffState, NEXT_PASSIVE_TICK_MS, BigInt(until));
            } else {
              localTickDeadline = until;
            }
          }
        }
      };
      const walBytes = checkpointOwner.health?.walBytes ?? 0;
      const slowBeforeTruncate =
        startedAt !== undefined && readProcessTimeMs() - startedAt >= SLOW_SQLITE_WAL_CHECKPOINT_MS;
      if (
        checkpointed &&
        request.checkpointMode === "PASSIVE" &&
        checkpointOwner.health?.state === "complete" &&
        walBytes > DEFAULT_SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES
      ) {
        const writerChanged = () =>
          worker &&
          (!canSchedule() ||
            checkpointOwner.observedAtNs !== worker.result.checkpoint.observedAtNs ||
            db.isTransaction ||
            isSqliteWalWorkerMaintained(db) ||
            readSqliteDatabaseWriteRevision(db, { requireSettled: true }) !== writeRevision);
        if (
          writerChanged() ||
          (isScheduled &&
            !isEmergency &&
            slowBeforeTruncate &&
            walBytes < EMERGENCY_SQLITE_WAL_BYTES)
        ) {
          deferred = true;
          truncateDeferred = true;
        } else {
          const truncate = () => {
            admitMaintenance("transaction");
            runWithSqliteBusyTimeout(db, 0, () => {
              beforeCheckpoint();
              return runTickCheckpoint("TRUNCATE");
            });
            return true;
          };
          if (worker?.deferred) {
            // Publish the copy and its backoff now. Only TRUNCATE must wait for
            // another writer lease, which can arrive after a new save or scan.
            truncateDeferred = true;
            recycle = () => {
              if (writerChanged()) {
                return "done";
              }
              leaseChecked = sidecars.closeBlocked;
              if (leaseChecked && !sidecars.check(checkpointOwner.recordError)) {
                // A full pass is waiting behind this tick. Let it inspect the
                // current WAL on the next lease instead of retrying this copy.
                return "done";
              }
              // PASSIVE already set its deadline before this lease was queued.
              startedAt = readProcessTimeMs();
              recordCompletion(runMaintenance(truncate));
              recordBackoff();
              return "done";
            };
          } else {
            truncate();
          }
        }
      }
      recordBackoff();
      if (checkpointed && request.maxPages > 0 && !request.continuation && !deferred) {
        try {
          maintain?.();
        } catch (error) {
          if (!isSqliteLockError(error)) {
            throw error;
          }
          plannerStatisticsDeferred = true;
        }
      }
      return checkpointed;
    });
    recordCompletion(completed && !truncateDeferred);
    return {
      ...(completed && recycle ? { recycle } : {}),
      reclaimedPages,
      checkpoint: checkpointOwner.snapshot,
      ...(deferred ? { deferred: true } : {}),
      ...(plannerStatisticsDeferred ? { plannerStatisticsDeferred: true } : {}),
    };
  };
  let stopCheckpointTick: (() => void) | undefined;
  const { maintain, drain } = createSqliteWalMaintenanceScheduler(
    db,
    (request, inspected, admission) => {
      // A lease that races the worker scan must pass inspection before
      // consuming its slot. Later checkpoint failures cannot replay a write.
      const probe = !inspected && sidecars.closeBlocked;
      if (probe && !sidecars.check(checkpointOwner.recordError)) {
        return "wait";
      }
      const identity = admission?.identity ?? workerIdentity;
      if (identity && request.maxPages === 0 && request.checkpointMode === "PASSIVE") {
        if (admission?.admit) {
          // Check before scanning the writer, then recheck at worker admission.
          const { skipped } = preparePeriodic(request, "grant");
          if (skipped) {
            return skipped;
          }
          // The lease resumes this writer before the worker opens its own descriptors.
          if (!probe) {
            sidecars.check();
          }
        }
        return runWorkerTick(request, identity, admission?.admit);
      }
      return maintainPeriodic(request, undefined, undefined, probe ? "lease" : inspected);
    },
    (maxPages) =>
      canSchedule()
        ? {
            maxPages,
            scheduled: true,
            checkpointMode: periodicCheckpointMode,
            checkpoint: checkpointOwner.snapshot,
          }
        : undefined,
    checkpointOwner.adopt,
    (error) => checkpointOwner.recordError(error),
    inspection === "writeback" && sidecars.scheduledScanEnabled ? sidecars.inspect : undefined,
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
      // Standalone stores inspect once per full interval, never on short ticks
      // or continuations. The state owner inspects inside the write scheduler.
      if (inspection === "periodic" && sidecars.scheduledScanEnabled) {
        await sidecars.inspect("full");
        if (scope.signal.aborted) {
          return;
        }
      }
      await maintain(512);
    });
  }
  if (checkpointTickMs > 0 && !isSqliteWalWorkerMaintained(db)) {
    let stopped = false;
    let tick: GatewayScheduledJob | undefined;
    let delayedUntil = 0;
    const cancelTick = () => {
      tick?.cancel();
      tick = undefined;
      delayedUntil = 0;
    };
    const armTick = (until = 0) => {
      if (!stopped && !tick && !scope.signal.aborted && !sidecars.invalidated) {
        delayedUntil = until;
        const delayMs = until
          ? Math.max(1, Math.ceil(until - readProcessTimeMs()))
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
      armTick(until > readProcessTimeMs() + checkpointTickMs ? until : 0);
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
      if (until <= readProcessTimeMs()) {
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
      stopCheckpointTick = schedule("tick", checkpointTickMs, () => maintain()).cancel;
    }
  }

  const beginClose = () => {
    stopCheckpointTick?.();
    runInDetachedAsyncContext(() => scope.beginClose());
    return cancelSqliteWalWriteAdmission(db);
  };

  // Direct native close and Symbol.dispose can retire a handle without calling
  // maintenance.close(). Fence queued work once native close has succeeded.
  if (timerIntervalMs > 0) {
    observeSqliteNativeClose(db, () => {
      if (!scope.signal.aborted) {
        void beginClose();
      }
    });
  }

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
    inspectIdle: () =>
      runMaintenance(() => {
        sidecars.check();
        return checkpointOwner.inspectIdle();
      })
        ? "healthy"
        : "retire",
    stop: async () => {
      try {
        await beginClose();
      } finally {
        await runInDetachedAsyncContext(() => scope.stop());
        await drain();
      }
    },
    close: (closeOptions) => {
      void beginClose();
      if (
        !db.isOpen ||
        sidecars.invalidated ||
        sidecars.closeBlocked ||
        isSqliteWalWorkerMaintained(db)
      ) {
        return false;
      }
      return runMaintenance(
        () =>
          sidecars.checkBeforeClose() &&
          runInspectedCheckpoint(closeOptions?.checkpointMode ?? checkpointMode),
      );
    },
  };
}

export function setSqliteSynchronous(db: DatabaseSync, mode: "NORMAL"): void {
  db.exec(`PRAGMA synchronous = ${mode};`);
}

export function setSqliteScratchStorage(db: DatabaseSync, storage: "FILE" | "MEMORY"): void {
  // sqlite-allow-raw -- Connection-local setting that decides where statement journals and sorts live.
  db.exec(`PRAGMA temp_store = ${storage};`);
}

export function configureSqliteConnectionPragmas(
  db: DatabaseSync,
  options: SqliteConnectionPragmaOptions = {},
): SqliteWalMaintenance {
  return configureSqliteConnectionPragmasInternal(db, options, "periodic");
}

export function configureStateSqliteConnectionPragmas(
  db: DatabaseSync,
  options: SqliteConnectionPragmaOptions,
  agentWriter?: SqliteWalTickRequest["identity"],
): SqliteWalMaintenance {
  return configureSqliteConnectionPragmasInternal(db, options, "writeback", agentWriter);
}

function configureSqliteConnectionPragmasInternal(
  db: DatabaseSync,
  options: SqliteConnectionPragmaOptions,
  inspection: SqliteWalInspection,
  agentWriter?: SqliteWalTickRequest["identity"],
): SqliteWalMaintenance {
  const { foreignKeys, synchronous, ...walOptions } = options;
  let resolvedJournalPolicy: ReturnType<typeof resolvePathJournalPolicy> | undefined;
  const maintenance = configureSqliteWalMaintenanceInternal(
    db,
    walOptions,
    inspection,
    (policy) => {
      resolvedJournalPolicy = policy;
    },
    agentWriter,
  );
  try {
    if (synchronous) {
      setSqliteSynchronous(db, synchronous);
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
