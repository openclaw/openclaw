// Configures SQLite WAL and related pragmas for local stores.
import fs from "node:fs";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { hasErrnoCode } from "./errno.js";
import { GatewayScheduler, type GatewayScheduledJob } from "./gateway-scheduler.js";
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
import { observeSqliteNativeClose } from "./sqlite-native-observer.js";
import { schemaAdmission } from "./sqlite-schema-admission.js";
import {
  createSqliteWalCheckpoint,
  type SqliteWalCheckpointMode,
  type SqliteWalCheckpointOptions,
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
  isSqliteWalWorkerMaintained,
  type SqliteWalPeriodicRequest,
  type SqliteWalPeriodicResult,
  type SqliteWalScan,
} from "./sqlite-wal-write-admission.js";

export type { SqliteWalHealth } from "./sqlite-wal-checkpoint.js";
export type { SqliteWalReclamationResult } from "./sqlite-wal-reclamation.js";

// WAL maintenance configures SQLite write-ahead logging and schedules bounded
// checkpoints so state databases do not accumulate unbounded WAL files.
// Inline automatic checkpoints run on the committing connection, and while a
// reader keeps the log from resetting every later commit above this threshold
// retries one and syncs the database file. Worker-maintained writers disable it
// when they register their owner and skip checkpoint-only ticks; worker
// connections tick inline, so this threshold only bounds an unmaintained writer.
const DEFAULT_SQLITE_WAL_AUTOCHECKPOINT_PAGES = 16_384;
const DEFAULT_SQLITE_WAL_CHECKPOINT_TICK_MS = 10 * 1000;
const DEFAULT_SQLITE_WAL_CHECKPOINT_INTERVAL_MS = 30 * 60 * 1000;
// SQLite applies this ceiling when a fully checkpointed WAL resets on the next
// commit. It matches the inline autocheckpoint threshold so only pathological
// high-water marks pay the truncation cost.
const DEFAULT_SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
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
    // Start behind the current receipt; only a completed checkpoint advances this fact.
    Atomics.store(new Int32Array(shared), 0, (writeRevision - 1) | 0);
    publishSqliteDatabaseAdmission(db, completedCheckpointKey, shared);
    shared = getSqliteDatabaseAdmission(db, completedCheckpointKey);
  }
  return shared ? new Int32Array(shared) : undefined;
}

export type SqliteWalMaintenance = {
  /** Last maintenance observation; reading it never checkpoints or probes storage. */
  readonly health?: SqliteWalHealth;
  checkpoint: () => boolean;
  maintainPeriodic?: (
    request: SqliteWalPeriodicRequest,
    admit?: (stage: "transaction" | "commit") => void,
    maintain?: () => void,
  ) => SqliteWalPeriodicResult;
  reclaimFreePages: (options?: SqliteWalReclamationOptions) => SqliteWalReclamationResult;
  /** Inspect this retained WAL connection, independently of checkpoint completion elsewhere. */
  inspectIdle?: () => "healthy" | "retire";
  /** Retire timer admission and join accepted maintenance before closing its database. */
  stop: () => Promise<void>;
  /** Native owners checkpoint; delegated handles leave the final checkpoint to worker close. */
  close: (options?: { checkpointMode?: SqliteWalCheckpointMode }) => boolean;
};

/** Options controlling WAL autocheckpoint and periodic checkpoint behavior. */
export type SqliteWalMaintenanceOptions = SqliteWalCheckpointOptions & {
  autoCheckpointPages?: number;
  busyTimeoutMs?: number;
  checkpointIntervalMs?: number;
  checkpointMode?: SqliteWalCheckpointMode;
  /** Owner-held synchronous exclusion around maintenance writes, including periodic vacuum. */
  runMaintenance?: (operation: () => boolean) => boolean;
  /** Offline maintenance retains the worker but excludes autonomous checkpoint writes. */
  isScheduledMaintenanceSuspended?: () => boolean;
};

export type SqliteConnectionPragmaOptions = SqliteWalMaintenanceOptions & {
  foreignKeys?: boolean;
  synchronous?: "NORMAL";
};

/** Restrict inspection connections without changing journal or persistence policy. */
export function configureSqliteReadOnlyPragmas(db: DatabaseSync): void {
  db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;");
}

/** Private snapshots publish one standalone file even when their source used WAL. */
export function configureSqliteSnapshotPragmas(db: DatabaseSync): void {
  setSqliteBusyTimeout(db, 30_000);
  db.exec("PRAGMA trusted_schema = OFF; PRAGMA journal_mode = DELETE;");
}

// auto_vacuum only takes effect when set before the first page is written.
// Existing databases require an offline VACUUM owned by doctor/maintenance.
function enableIncrementalAutoVacuumForFreshDatabase(db: DatabaseSync): void {
  const location = db.location();
  const schema = location
    ? peekSqliteDatabaseAdmissionForPath(location, schemaAdmission)
    : undefined;
  // An admitted header or schema object already proves this file has allocated pages.
  if (schema && (schema.userVersion > 0 || schema.tables.size > 0 || schema.views.size > 0)) {
    return;
  }
  const row = db.prepare("PRAGMA page_count").get() as { page_count?: unknown } | undefined;
  if (row?.page_count === 0) {
    db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
  }
}

/**
 * Configure lock retry before inspecting or mutating a fresh database header.
 * Concurrent first opens can otherwise fail before schema transactions begin.
 */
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

/** Enable WAL without scheduling maintenance; the caller owns this connection. */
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
        // SQLite's in-memory databases cannot use WAL and correctly retain
        // journal_mode=memory. They have no sidecars or checkpoint work.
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
          // A busy handler can be bypassed to avoid deadlock. Disable it after
          // the first BUSY so explicit retries cannot overrun this deadline.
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
  } catch {
    // Older SQLite builds may ignore or reject platform-specific pragmas. WAL
    // setup should still proceed because this is a durability upgrade, not a
    // prerequisite for opening the store.
  }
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
  // Checkpoint-only ticks keep commits off the checkpoint between periodic passes.
  const checkpointTickMs =
    checkpointIntervalMs > DEFAULT_SQLITE_WAL_CHECKPOINT_TICK_MS
      ? DEFAULT_SQLITE_WAL_CHECKPOINT_TICK_MS
      : 0;
  const checkpointMode = options.checkpointMode ?? "TRUNCATE";
  const periodicCheckpointMode = options.checkpointMode ?? "PASSIVE";
  const journalPolicy = options.databasePath
    ? resolvePathJournalPolicy(options.databasePath)
    : "wal";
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
  db.exec(
    `PRAGMA wal_autocheckpoint = ${isSqliteWalWorkerMaintained(db) ? 0 : autoCheckpointPages};`,
  );
  db.exec(`PRAGMA journal_size_limit = ${DEFAULT_SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES};`);
  const scope = maintenanceScheduler.scope();
  const sidecars = guardSqliteWalWriteback(db, options, inspection, () => scope.beginClose());
  const checkpointOwner = createSqliteWalCheckpoint(
    db,
    options,
    DEFAULT_SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES,
  );
  const runInspectedCheckpoint = checkpointOwner.checkpoint;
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
      throw new Error("SQLite page reclamation owner is unavailable");
    }
    return { ...result, checkpoint: checkpointOwner.snapshot };
  };

  const maintenanceId = `sqlite-wal:${++nextMaintenanceId}`;
  let completedTickRevision: number | undefined;
  const maintainPeriodic = (
    request: SqliteWalPeriodicRequest,
    admit?: (stage: "transaction" | "commit") => void,
    maintain?: () => void,
    inspected: boolean | "lease" = false,
  ): SqliteWalPeriodicResult => {
    if (sidecars.invalidated) {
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
      // A sibling's complete checkpoint also settles previously blocked frames. Do not
      // relay this connection's older blocked/error observation as the new outcome.
      return {
        reclaimedPages: 0,
        checkpoint:
          checkpointOwner.health?.state === "complete" ? checkpointOwner.snapshot : undefined,
      };
    }
    let leaseChecked = inspected === "lease";
    const beforeCheckpoint = () => {
      if (inspected !== true && !leaseChecked) {
        sidecars.check();
      }
      leaseChecked = false;
    };
    const runTickCheckpoint = (mode: SqliteWalCheckpointMode) =>
      checkpointOwner.checkpoint(mode, { quiet });
    const completed = runMaintenance(() => {
      let checkpointed: boolean;
      if (checkpointOnly) {
        // SQLite never calls the busy handler for PASSIVE; this pass cannot vacuum.
        admit?.("transaction");
        beforeCheckpoint();
        checkpointed = runTickCheckpoint("PASSIVE");
      } else {
        const reclaimed = reclaimSqliteWalFreePages(
          db,
          runTickCheckpoint,
          {
            checkpointMode: request.checkpointMode,
            maxPages: request.maxPages,
            beforeMutation: () => admit?.("transaction"),
            onCommit: () => admit?.("commit"),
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
      if (
        checkpointed &&
        request.checkpointMode === "PASSIVE" &&
        (checkpointOwner.health?.walBytes ?? 0) > DEFAULT_SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES
      ) {
        // A completed PASSIVE checkpoint need not recycle its high-water file
        // until another commit. Try once without waiting for readers or writers.
        admit?.("transaction");
        beforeCheckpoint();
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
    // A sibling commit during the checkpoint is picked up by the next tick.
    // Blocked/error observations keep retrying even without another write.
    completedTickRevision =
      completed && checkpointOwner.health?.state === "complete" ? writeRevision : undefined;
    if (sharedCompletion && completedTickRevision !== undefined) {
      Atomics.store(sharedCompletion, 0, completedTickRevision);
    }
    return { reclaimedPages, checkpoint: checkpointOwner.snapshot };
  };
  let stopCheckpointTick: (() => void) | undefined;
  const { maintain, drain } = createSqliteWalMaintenanceScheduler(
    db,
    (request, inspected) => {
      // A lease that races the worker scan must pass inspection before
      // consuming its slot. Later checkpoint failures cannot replay a write.
      const probe = !inspected && sidecars.closeBlocked;
      if (probe && !sidecars.check(checkpointOwner.recordError)) {
        return "wait";
      }
      return maintainPeriodic(request, undefined, undefined, probe ? "lease" : inspected);
    },
    (maxPages) =>
      timerIntervalMs > 0 &&
      !scope.signal.aborted &&
      !sidecars.invalidated &&
      !sidecars.maintenancePaused &&
      !options.isScheduledMaintenanceSuspended?.()
        ? {
            maxPages,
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
        // Spread the default first maintenance wave across 30–60 minutes after open.
        // Checkpoint ticks and explicitly selected maintenance intervals keep their deadlines.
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
    const cancelTick = () => {
      tick?.cancel();
      tick = undefined;
    };
    const armTick = () => {
      if (!stopped && !tick && !scope.signal.aborted && !sidecars.invalidated) {
        tick = runInDetachedAsyncContext(() =>
          scope.schedule({
            id: `${maintenanceId}:tick`,
            delayMs: checkpointTickMs,
            run: runTick,
          }),
        );
      }
    };
    const runTick = async () => {
      tick = undefined;
      await maintain();
      if (stopped) {
        return;
      }
      const revision = readSqliteDatabaseWriteRevision(db);
      const completed =
        revision === undefined ? undefined : sharedCompletedCheckpoint(db, revision);
      if (completed && Atomics.load(completed, 0) === revision) {
        cancelTick();
      } else {
        // Blocked readers and suspended maintenance still need their existing retry deadline.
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
      // Untracked writers and explicit blocking policies retain their published cadence.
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

/** Configure per-connection SQLite pragmas in the safe lock-retry/WAL order. */
export function configureSqliteConnectionPragmas(
  db: DatabaseSync,
  options: SqliteConnectionPragmaOptions = {},
): SqliteWalMaintenance {
  return configureSqliteConnectionPragmasInternal(db, options, "periodic");
}

export function configureStateSqliteConnectionPragmas(
  db: DatabaseSync,
  options: SqliteConnectionPragmaOptions,
): SqliteWalMaintenance {
  return configureSqliteConnectionPragmasInternal(db, options, "writeback");
}

function configureSqliteConnectionPragmasInternal(
  db: DatabaseSync,
  options: SqliteConnectionPragmaOptions,
  inspection: SqliteWalInspection,
): SqliteWalMaintenance {
  const { foreignKeys, synchronous, ...walOptions } = options;
  const maintenance = configureSqliteWalMaintenanceInternal(db, walOptions, inspection);
  try {
    if (synchronous) {
      db.exec(`PRAGMA synchronous = ${synchronous};`);
    }
    if (foreignKeys) {
      db.exec("PRAGMA foreign_keys = ON;");
    }
    return maintenance;
  } catch (error) {
    // The caller cannot dispose maintenance until this function returns it.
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
