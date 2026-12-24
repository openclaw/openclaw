import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import { runWithSqliteBusyTimeout } from "./sqlite-busy-timeout.js";
import { isSqliteLockError } from "./sqlite-error-diagnostics.js";
import { runSqliteImmediateTransactionSync } from "./sqlite-transaction.js";
import type {
  SqliteWalCheckpointMode,
  SqliteWalCheckpointSnapshot,
} from "./sqlite-wal-checkpoint.js";

const VACUUM_UNIT_TARGET_MS = 100;
const VACUUM_UNIT_INITIAL_PAGES = 8;
const VACUUM_UNIT_SHRINK_FLOOR_PAGES = 128;
const vacuumPageBudgets = new WeakMap<DatabaseSync, number>();

export type SqliteWalReclamationOptions = {
  maxPages?: number;
  yieldAfterCheckpointMs?: number;
  checkpointMode?: SqliteWalCheckpointMode;
  beforeMutation?: () => void;
  onCommit?: () => void;
  afterCommit?: () => void;
};

export type SqliteWalReclamationResult = {
  checkpointCompleted: boolean;
  checkpoint?: SqliteWalCheckpointSnapshot;
  freePagesBefore: number | null;
  remainingFreePages: number | null;
  checkpointCalls: number;
  checkpointIncomplete: number;
  checkpointMs: number;
  checkpointMaxMs: number;
  queryMs: number;
  vacuumMs: number;
  vacuumPasses: number;
  vacuumPagesRequested: number;
};

export function createSqliteWalReclamationResult(): SqliteWalReclamationResult {
  return {
    checkpointCompleted: false,
    freePagesBefore: null,
    remainingFreePages: null,
    checkpointCalls: 0,
    checkpointIncomplete: 0,
    checkpointMs: 0,
    checkpointMaxMs: 0,
    queryMs: 0,
    vacuumMs: 0,
    vacuumPasses: 0,
    vacuumPagesRequested: 0,
  };
}

export function readSqliteFreePageCount(
  database: DatabaseSync,
  diagnostics?: Pick<SqliteWalReclamationResult, "queryMs">,
): number {
  const startedAt = diagnostics ? performance.now() : 0;
  try {
    return Number(
      // sqlite-allow-raw -- Physical page accounting belongs to the WAL owner.
      database.prepare("PRAGMA freelist_count").get()?.freelist_count ?? 0,
    );
  } finally {
    if (diagnostics) {
      diagnostics.queryMs += performance.now() - startedAt;
    }
  }
}

export function reclaimSqliteWalFreePages(
  database: DatabaseSync,
  runCheckpoint: (mode: SqliteWalCheckpointMode) => boolean,
  options: SqliteWalReclamationOptions,
): SqliteWalReclamationResult {
  const result = createSqliteWalReclamationResult();
  const checkpoint = () => {
    let elapsed = 0;
    const runTimedCheckpoint = (checkpointMode: SqliteWalCheckpointMode) => {
      const startedAt = performance.now();
      try {
        return runCheckpoint(checkpointMode);
      } finally {
        elapsed += performance.now() - startedAt;
      }
    };
    options.beforeMutation?.();
    try {
      const mode = options.checkpointMode ?? "TRUNCATE";
      let completed = runTimedCheckpoint(mode);
      result.checkpointCalls++;
      result.checkpointIncomplete += Number(!completed);
      if (!completed && mode === "TRUNCATE") {
        options.beforeMutation?.();
        completed = runTimedCheckpoint("PASSIVE");
        result.checkpointCalls++;
        result.checkpointIncomplete += Number(!completed);
      }
      result.checkpointCompleted = completed;
      return completed;
    } finally {
      result.checkpointMs += elapsed;
      result.checkpointMaxMs = Math.max(result.checkpointMaxMs, elapsed);
    }
  };
  if (options.maxPages === 0 && options.checkpointMode === "PASSIVE") {
    checkpoint();
    return result;
  }
  return runWithSqliteBusyTimeout(database, 0, () => {
    if (
      !checkpoint() ||
      options.maxPages === 0 ||
      result.checkpointMs >= (options.yieldAfterCheckpointMs ?? Infinity)
    ) {
      return result;
    }
    const before = readSqliteFreePageCount(database, result);
    result.freePagesBefore = before;
    result.remainingFreePages = before;
    if (!Number.isSafeInteger(before) || before <= 0) {
      return result;
    }
    const pages = Math.min(
      vacuumPageBudgets.get(database) ?? VACUUM_UNIT_INITIAL_PAGES,
      before,
      options.maxPages ?? 512,
    );
    if (!Number.isSafeInteger(pages) || pages <= 0) {
      throw new Error("SQLite page reclamation requires a positive integer page limit");
    }
    const startedAt = performance.now();
    let entered = false;
    try {
      runSqliteImmediateTransactionSync(
        database,
        () => {
          entered = true;
          options.beforeMutation?.();
          result.vacuumPasses++;
          result.vacuumPagesRequested += pages;
          // sqlite-allow-raw -- Bound physical maintenance within its admitted synchronous transaction.
          database.exec(`PRAGMA incremental_vacuum(${pages});`);
          options.onCommit?.();
        },
        {
          beginLockFailureReporting: "suppress",
          busyTimeoutMs: 0,
          operationLabel: "incremental-vacuum",
        },
      );
    } catch (error) {
      if (entered || !isSqliteLockError(error)) {
        throw error;
      }
      return result;
    } finally {
      result.vacuumMs += performance.now() - startedAt;
    }
    options.afterCommit?.();
    const checkpointMsBefore = result.checkpointMs;
    const checkpointed = checkpoint();
    const unitMs = result.vacuumMs + result.checkpointMs - checkpointMsBefore;
    vacuumPageBudgets.set(
      database,
      Math.min(
        512,
        pages * 2,
        Math.max(
          VACUUM_UNIT_SHRINK_FLOOR_PAGES,
          Math.floor((pages * VACUUM_UNIT_TARGET_MS) / Math.max(unitMs, 0.001)),
        ),
      ),
    );
    if (checkpointed) {
      result.remainingFreePages = readSqliteFreePageCount(database, result);
    }
    return result;
  });
}
