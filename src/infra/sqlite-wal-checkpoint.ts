import fs from "node:fs";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { registerListener } from "../shared/listeners.js";
import { hasErrnoCode } from "./errno.js";
import { formatErrorMessage } from "./errors.js";
import { readProcessClockNs, readProcessTimeMs } from "./process-clock.js";
import { normalizeSqliteNumber, readFiniteSqliteNumber } from "./sqlite-number.js";
import {
  readSqliteReaderDiagnosticsForPath,
  sqliteReaderDatabasePathKey,
  type SqliteReaderDiagnostic,
  type SqliteReaderDiagnostics,
} from "./sqlite-reader-lifecycle.js";

export type SqliteWalCheckpointMode = "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE";

export type SqliteWalCheckpointOptions = {
  databaseLabel?: string;
  databasePath?: string;
  onCheckpointError?: (error: unknown) => void;
};

export type SqliteWalHealth = {
  state: "complete" | "blocked" | "error";
  observedAtMs: number;
  walBytes: number | null;
  databaseBytes: number | null;
  logFrames: number | null;
  checkpointedFrames: number | null;
  lastCompletedAtMs: number | null;
  consecutiveBlocked: number;
  bytePressure: boolean;
  warning: boolean;
  error?: string;
  activeReaders?: SqliteReaderDiagnostic[];
  readerDiagnostics?: Array<Omit<SqliteReaderDiagnostics, "activeReaders">>;
};

export type SqliteWalCheckpointSnapshot = {
  health: SqliteWalHealth;
  observedAtNs: bigint;
  lastCompletedAtNs?: bigint;
};
export type SqliteWalCheckpointObservation = SqliteWalCheckpointSnapshot & { databasePath: string };
const checkpointListeners = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteWalCheckpointListeners"),
  () => new Set<(observation: SqliteWalCheckpointObservation) => void>(),
);

export function onSqliteWalCheckpoint(
  listener: (observation: SqliteWalCheckpointObservation) => void,
): () => void {
  return registerListener(checkpointListeners, listener);
}

function observeSqliteWalCheckpointHealth(
  databasePath: string,
  health: SqliteWalHealth,
): SqliteWalHealth {
  const {
    activeReaders: previousReaders,
    readerDiagnostics: previousDiagnostics,
    ...observation
  } = health;
  if (health.state === "complete") {
    return observation;
  }
  const { activeReaders, ...local } = readSqliteReaderDiagnosticsForPath(databasePath);
  return {
    ...observation,
    activeReaders: [
      ...(previousReaders ?? []).filter((reader) => reader.threadId !== local.threadId),
      ...activeReaders,
    ]
      .toSorted((left, right) => right.ageMs - left.ageMs)
      .slice(0, 8),
    readerDiagnostics: [
      ...(previousDiagnostics ?? []).filter((diagnostic) => diagnostic.threadId !== local.threadId),
      local,
    ].slice(-8),
  };
}

function notifyCheckpoint(databasePath: string, snapshot: SqliteWalCheckpointSnapshot): void {
  for (const listener of checkpointListeners) {
    try {
      listener({
        databasePath: sqliteReaderDatabasePathKey(databasePath),
        health: structuredClone(snapshot.health),
        observedAtNs: snapshot.observedAtNs,
        lastCompletedAtNs: snapshot.lastCompletedAtNs,
      });
    } catch {}
  }
}

export function publishSqliteWalCheckpointObservation(
  databasePath: string,
  snapshot: SqliteWalCheckpointSnapshot,
): SqliteWalCheckpointSnapshot {
  const observed = {
    health: observeSqliteWalCheckpointHealth(databasePath, snapshot.health),
    observedAtNs: snapshot.observedAtNs,
    lastCompletedAtNs: snapshot.lastCompletedAtNs,
  };
  notifyCheckpoint(databasePath, observed);
  return observed;
}

function sqliteFileBytes(pathname: string): number {
  try {
    return fs.statSync(pathname).size;
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return 0;
    }
    throw error;
  }
}

function readCheckpointResult(row: Record<string, SQLOutputValue> | undefined) {
  const [busy, logFrames, checkpointedFrames] = Object.values(row ?? {}).map((value) =>
    normalizeSqliteNumber(typeof value === "number" || typeof value === "bigint" ? value : null),
  );
  if (busy === undefined || logFrames === undefined || checkpointedFrames === undefined) {
    throw new Error("SQLite returned an invalid WAL checkpoint result");
  }
  return { busy, logFrames, checkpointedFrames };
}

const MAX_RECENT_CHECKPOINTS = 32;
const recentCheckpoints = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteRecentCheckpoints"),
  (): { start: number; end: number }[] => [],
);

export function sqliteWalCheckpointOverlapMs(posted: number, received: number): number | undefined {
  if (recentCheckpoints.length === MAX_RECENT_CHECKPOINTS && posted < recentCheckpoints[0]!.start) {
    return undefined;
  }
  let overlap = 0;
  let until = received;
  for (let i = recentCheckpoints.length - 1; i >= 0; i--) {
    const { start, end } = recentCheckpoints[i]!;
    if (end <= posted) {
      break;
    }
    overlap += Math.max(0, Math.min(end, until) - Math.max(start, posted));
    until = Math.min(start, until);
  }
  return Math.round(overlap) || undefined;
}

function checkpoint(database: DatabaseSync, mode: SqliteWalCheckpointMode) {
  const start = readProcessTimeMs();
  try {
    return database.prepare(`PRAGMA wal_checkpoint(${mode});`).get(); // sqlite-allow-raw -- WAL checkpoint primitive under caller-owned admission.
  } finally {
    recentCheckpoints.push({ start, end: readProcessTimeMs() });
    if (recentCheckpoints.length > MAX_RECENT_CHECKPOINTS) {
      recentCheckpoints.shift();
    }
  }
}

export class SqliteWalCheckpointBusyError extends Error {}

export function enableMacosCheckpointFullfsync(db: DatabaseSync): void {
  if (process.platform !== "darwin") {
    return;
  }
  try {
    db.exec("PRAGMA checkpoint_fullfsync = 1;"); // sqlite-allow-raw -- macOS checkpoint durability belongs to the WAL owner.
  } catch {}
}

const SQLITE_WAL_FLUSH_MAX_PASSES = 5;
const SQLITE_WAL_FLUSH_BUSY_WAIT_MS = 30_000;
const SQLITE_WAL_FLUSH_BUSY_RETRY_MS = 50;

// SQLite skips the database sync when a commit lands during a PASSIVE copy; repeat to cover it.
export function flushSqliteWal(database: DatabaseSync, beforeCheckpoint: () => void): void {
  enableMacosCheckpointFullfsync(database);
  const busyDeadline = readProcessTimeMs() + SQLITE_WAL_FLUSH_BUSY_WAIT_MS;
  const retry = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  let flushedFrames = 0;
  let passes = 0;
  while (passes < SQLITE_WAL_FLUSH_MAX_PASSES) {
    beforeCheckpoint();
    const { busy, logFrames } = readCheckpointResult(checkpoint(database, "PASSIVE"));
    if (busy !== 0) {
      if (readProcessTimeMs() >= busyDeadline) {
        throw new SqliteWalCheckpointBusyError("Another SQLite checkpoint is still running");
      }
      Atomics.wait(retry, 0, 0, SQLITE_WAL_FLUSH_BUSY_RETRY_MS);
      continue;
    }
    if (logFrames === flushedFrames) {
      return;
    }
    flushedFrames = logFrames;
    passes++;
  }
}

export function truncateSqliteWal(database: DatabaseSync, sqlitePath: string): void {
  const row = checkpoint(database, "TRUNCATE");
  const busy = readFiniteSqliteNumber(row?.busy ?? (row ? Object.values(row)[0] : undefined));
  if (busy === undefined) {
    throw new Error(`SQLite checkpoint returned an invalid result for ${sqlitePath}.`);
  }
  if (busy !== 0) {
    throw new SqliteWalCheckpointBusyError(
      `SQLite checkpoint remained busy for ${sqlitePath}. Stop OpenClaw and retry.`,
    );
  }
}

export function createSqliteWalCheckpoint(
  database: DatabaseSync,
  options: SqliteWalCheckpointOptions,
  journalSizeLimitBytes: number,
) {
  let snapshot: SqliteWalCheckpointSnapshot | undefined;

  const checkpointObservation = (): SqliteWalHealth => ({
    state: "error",
    observedAtMs: Date.now(),
    walBytes: null,
    databaseBytes: null,
    logFrames: null,
    checkpointedFrames: null,
    lastCompletedAtMs: snapshot?.health.lastCompletedAtMs ?? null,
    consecutiveBlocked: 0,
    bytePressure: false,
    warning: true,
  });

  const recordCheckpointError = (error: unknown, observation = checkpointObservation()): void => {
    const failed: SqliteWalHealth = {
      ...observation,
      observedAtMs: Date.now(),
      state: "error",
      consecutiveBlocked: 0,
      bytePressure: false,
      warning: true,
      error: formatErrorMessage(error),
    };
    snapshot = {
      observedAtNs: readProcessClockNs(),
      lastCompletedAtNs: snapshot?.lastCompletedAtNs,
      health: options.databasePath
        ? observeSqliteWalCheckpointHealth(options.databasePath, failed)
        : failed,
    };
    if (options.databasePath) {
      notifyCheckpoint(options.databasePath, snapshot);
    }
    options.onCheckpointError?.(error);
  };

  const recordCheckpoint = (
    mode: SqliteWalCheckpointMode,
    row: Record<string, SQLOutputValue> | undefined,
    quiet: boolean,
  ): boolean => {
    const observedAtNs = readProcessClockNs();
    const observation = checkpointObservation();
    let busy: boolean;
    let sizeError: unknown;
    try {
      const { busy: busyResult, logFrames, checkpointedFrames } = readCheckpointResult(row);
      busy = busyResult !== 0;
      observation.logFrames = logFrames;
      observation.checkpointedFrames = checkpointedFrames;
      observation.state = busy || checkpointedFrames < logFrames ? "blocked" : "complete";
      if (observation.state === "complete") {
        observation.lastCompletedAtMs = observation.observedAtMs;
      } else {
        observation.consecutiveBlocked = (snapshot?.health.consecutiveBlocked ?? 0) + 1;
      }
      if (options.databasePath) {
        try {
          observation.databaseBytes = sqliteFileBytes(options.databasePath);
          observation.walBytes = sqliteFileBytes(`${options.databasePath}-wal`);
        } catch (error) {
          sizeError = error;
          observation.error = formatErrorMessage(error);
        }
      }
      observation.bytePressure =
        observation.state === "blocked" &&
        observation.walBytes !== null &&
        observation.databaseBytes !== null &&
        observation.walBytes > Math.max(2 * observation.databaseBytes, journalSizeLimitBytes);
      observation.warning =
        observation.bytePressure ||
        (observation.state === "blocked" && observation.consecutiveBlocked >= 2);
      snapshot = {
        observedAtNs,
        lastCompletedAtNs:
          observation.state === "complete" ? observedAtNs : snapshot?.lastCompletedAtNs,
        health: options.databasePath
          ? observeSqliteWalCheckpointHealth(options.databasePath, observation)
          : observation,
      };
      if (options.databasePath) {
        notifyCheckpoint(options.databasePath, snapshot);
      }
    } catch (error) {
      recordCheckpointError(error, observation);
      return false;
    }
    if (observation.error !== undefined) {
      options.onCheckpointError?.(sizeError);
    }
    if (observation.warning && !quiet) {
      const label = options.databaseLabel ?? "sqlite database";
      options.onCheckpointError?.(
        new Error(
          `${label} WAL checkpoint ${mode} ${busy ? "remained busy" : "blocked by a reader"}`,
        ),
      );
    }
    return observation.state === "complete";
  };

  return {
    adopt(this: void, received: SqliteWalCheckpointSnapshot): void {
      if (
        snapshot &&
        snapshot.observedAtNs >= received.observedAtNs &&
        (snapshot.lastCompletedAtNs ?? 0n) >= (received.lastCompletedAtNs ?? 0n)
      ) {
        return;
      }
      const completed =
        (snapshot?.lastCompletedAtNs ?? 0n) > (received.lastCompletedAtNs ?? 0n)
          ? snapshot
          : received;
      if (!snapshot || received.observedAtNs > snapshot.observedAtNs) {
        snapshot = structuredClone(received);
      }
      snapshot.lastCompletedAtNs = completed?.lastCompletedAtNs;
      snapshot.health.lastCompletedAtMs = completed?.health.lastCompletedAtMs ?? null;
      if (options.databasePath) {
        snapshot.health = observeSqliteWalCheckpointHealth(options.databasePath, snapshot.health);
        notifyCheckpoint(options.databasePath, snapshot);
      }
    },
    checkpoint(
      this: void,
      mode: SqliteWalCheckpointMode,
      checkpointOptions: { quiet?: boolean } = {},
    ): boolean {
      try {
        return recordCheckpoint(mode, checkpoint(database, mode), checkpointOptions.quiet === true);
      } catch (error) {
        recordCheckpointError(error);
        return false;
      }
    },
    recordError: recordCheckpointError,
    inspectIdle(this: void): boolean {
      const { busy, logFrames, checkpointedFrames } = readCheckpointResult(
        checkpoint(database, "PASSIVE"),
      );
      return (
        busy === 0 && logFrames >= 0 && checkpointedFrames >= 0 && checkpointedFrames <= logFrames
      );
    },
    get health() {
      return snapshot ? structuredClone(snapshot.health) : undefined;
    },
    get observedAtNs() {
      return snapshot?.observedAtNs;
    },
    get snapshot() {
      return snapshot ? structuredClone(snapshot) : undefined;
    },
  };
}
