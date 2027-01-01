import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { tryReadDiskSpace } from "./disk-space.js";
import {
  isPrivateDirectoryCreationRefused,
  markPrivateDirectoryCreationRefused,
} from "./private-directory-creation.js";
import { realpathOrUndefined } from "./realpath-or-undefined.js";
import { tryProcessCwd } from "./safe-cwd.js";
import {
  isSqliteLockError,
  markSqliteInspectionOperation,
  readSqliteInspectionOperation,
} from "./sqlite-error-diagnostics.js";
import { SqliteSnapshotCleanupError } from "./sqlite-lifecycle-errors.js";
import {
  createPrivateSqliteTempDirectorySync,
  resolvePrivateSqliteSnapshotStagingRoot,
} from "./sqlite-private-directory.js";
import {
  preparationCleanupError,
  registerSnapshotTempDirectory,
  removeTempDirectory,
  removeTempDirectoryAsync,
  retainSnapshotWork,
  retireSqliteSnapshotPayload,
} from "./sqlite-readonly-location-cleanup.js";
import {
  hasSqliteSnapshotCapacityCode,
  SqliteSnapshotCapacityError,
} from "./sqlite-snapshot-capacity-error.js";
import { sqliteSnapshotSourceFileSize } from "./sqlite-snapshot-policy.js";
import {
  acquireSqliteSnapshotToken as snapshotToken,
  beginSqliteSnapshotRetirement,
  isSqliteSnapshotStagingName,
  SQLITE_SNAPSHOT_PREFIX as prefix,
} from "./sqlite-snapshot-retirement.js";
import type { SqliteStagingToken as SnapshotToken } from "./sqlite-staging-token.js";

export function acquireSqliteSnapshotReadToken(directory: string): () => void {
  return snapshotToken(directory, "read");
}

export function reconcileSqliteSnapshotRetirement(directory: string): void {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })) {
    return;
  }
  const retirement = beginSqliteSnapshotRetirement(directory, { cutoff: Number.POSITIVE_INFINITY });
  try {
    for (const _ of retireSqliteSnapshotPayload(retirement)) {
    }
  } finally {
    retirement.release();
  }
}

export function sqliteSnapshotStagingError(
  tempDir: string,
  cause: unknown,
  allocation = false,
  sourcePath?: string,
): unknown {
  markSqliteInspectionOperation(cause, "snapshot");
  let destination = allocation;
  let capacity = false;
  let cleanupFailure = false;
  let sqliteErrcode: number | undefined;
  for (let depth = 0, error = cause; depth < 8 && error instanceof Error; depth += 1) {
    cleanupFailure ||=
      error instanceof AggregateError || error instanceof SqliteSnapshotCleanupError;
    const { errcode, path: errorPath }: NodeJS.ErrnoException & { errcode?: unknown } = error;
    capacity ||= hasSqliteSnapshotCapacityCode(error);
    if (
      capacity ||
      (typeof errcode === "number" && [13, 778, 1034, 1290].includes(errcode)) ||
      `${errorPath ?? ""}${path.sep}`.startsWith(`${tempDir}${path.sep}`)
    ) {
      destination = true;
      if (typeof errcode === "number") {
        sqliteErrcode = errcode;
      }
    }
    error = error.cause;
  }
  if (!destination) {
    return cause;
  }
  const guidance = capacity
    ? "free disk space/quota"
    : "check filesystem health and write permissions";
  let capacityDetail = "";
  if (capacity && sourcePath) {
    try {
      const estimatedBytes =
        sqliteSnapshotSourceFileSize(sourcePath) +
        sqliteSnapshotSourceFileSize(`${sourcePath}-wal`) +
        sqliteSnapshotSourceFileSize(`${sourcePath}-journal`);
      const availableBytes = tryReadDiskSpace(tempDir)?.availableBytes;
      const liveWal = fs.existsSync(`${sourcePath}-wal`) && fs.existsSync(`${sourcePath}-shm`);
      capacityDetail = `; estimated ${estimatedBytes} bytes needed; ${availableBytes === undefined ? "available bytes unknown" : `${availableBytes} bytes available`}; source ${liveWal ? "has live WAL sidecars" : "has no live WAL sidecars"}`;
    } catch {}
  }
  const cwd = tryProcessCwd();
  const normalizeRoot = (directory: string) =>
    cwd ? path.resolve(cwd, directory) : path.normalize(directory);
  let root = normalizeRoot(allocation ? tempDir : path.dirname(tempDir));
  const configuredTemp = tmpdir();
  const temporary = normalizeRoot(configuredTemp);
  const physical =
    process.platform === "win32" || root === temporary
      ? temporary
      : realpathOrUndefined(configuredTemp);
  const isTemporary = () => root === temporary || root === physical;
  while (!isTemporary() && isSqliteSnapshotStagingName(path.basename(root))) {
    root = path.dirname(root);
  }
  const temporaryVariable = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const privateRootVariable =
    process.env.OPENCLAW_UPDATE_IN_PROGRESS === "1" ? "TMPDIR" : "XDG_CACHE_HOME";
  const selector = isTemporary() ? temporaryVariable : privateRootVariable;
  const displayRoot = allocation && tempDir === configuredTemp ? tempDir : root;
  const message = `${cause instanceof Error ? cause.message : String(cause)}${sqliteErrcode !== undefined ? ` (SQLite errcode=${sqliteErrcode})` : ""}; snapshot staging root ${displayRoot}${capacityDetail}: ${guidance} or set ${selector} to a writable filesystem`;
  const error =
    capacity && !cleanupFailure && readSqliteInspectionOperation(cause) !== "source"
      ? new SqliteSnapshotCapacityError(message, { cause })
      : new Error(message, { cause });
  return isPrivateDirectoryCreationRefused(cause)
    ? markPrivateDirectoryCreationRefused(error)
    : error;
}

export async function createSqliteSnapshotStagingDirectory(
  stagingRoot = resolvePrivateSqliteSnapshotStagingRoot(),
  allowLegacyWorker = false,
  signal?: AbortSignal,
  asynchronousCleanup = false,
): Promise<string> {
  signal?.throwIfAborted();
  try {
    return await allocateSqliteSnapshotStagingDirectory(
      stagingRoot,
      allowLegacyWorker,
      signal,
      asynchronousCleanup,
    );
  } catch (error) {
    if (
      error instanceof SqliteSnapshotCleanupError ||
      (asynchronousCleanup && error instanceof AggregateError)
    ) {
      throw error;
    }
    signal?.throwIfAborted();
    markSqliteInspectionOperation(error, "snapshot");
    throw error;
  }
}

async function allocateSqliteSnapshotStagingDirectory(
  root = resolvePrivateSqliteSnapshotStagingRoot(),
  allowLegacyWorker = false,
  signal?: AbortSignal,
  asynchronousCleanup = false,
): Promise<string> {
  signal?.throwIfAborted();
  if (asynchronousCleanup) {
    const controller = new AbortController();
    return retainSnapshotWork(
      (async () => {
        const { allocateWorkerOwnedSqliteSnapshotDirectory } =
          await import("./sqlite-snapshot-staging-allocation.js");
        signal?.throwIfAborted();
        controller.signal.throwIfAborted();
        const owned = await allocateWorkerOwnedSqliteSnapshotDirectory(
          root,
          allowLegacyWorker,
          signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        );
        registerSnapshotTempDirectory(owned.directory);
        if (signal?.aborted || controller.signal.aborted) {
          if (!(await removeTempDirectoryAsync(owned.directory))) {
            throw new SqliteSnapshotCleanupError(
              `SQLite snapshot cleanup failed: ${owned.directory}`,
            );
          }
          signal?.throwIfAborted();
          controller.signal.throwIfAborted();
        }
        return owned.directory;
      })(),
      () => controller.abort(new Error("SQLite snapshot allocation stopped")),
    );
  }
  return createSqliteSnapshotStagingDirectorySync(root, allowLegacyWorker);
}

export function createSqliteSnapshotStagingDirectorySync(
  root = resolvePrivateSqliteSnapshotStagingRoot(),
  allowLegacyWorker = false,
): string {
  const owned = createSqliteSnapshotStagingTokenSync(root, allowLegacyWorker);
  registerSnapshotTempDirectory(owned.directory, owned.release);
  return owned.directory;
}

export function createSqliteSnapshotStagingTokenSync(
  root = resolvePrivateSqliteSnapshotStagingRoot(),
  allowLegacyWorker = false,
): { directory: string; release: SnapshotToken } {
  let directory: string | undefined;
  try {
    directory = createPrivateSqliteTempDirectorySync(
      root,
      allowLegacyWorker ? `openclaw-sqlite-readonly-${process.pid}-` : prefix,
    );
    return { directory, release: snapshotToken(directory, "create") };
  } catch (error) {
    const failure =
      directory && isSqliteLockError(error)
        ? markSqliteInspectionOperation(error, "snapshot")
        : sqliteSnapshotStagingError(root, error, true);
    if (directory) {
      const errors: unknown[] = [failure];
      if (!removeTempDirectory(directory, (error) => errors.push(error))) {
        throw preparationCleanupError(errors, `SQLite snapshot allocation in ${directory}`);
      }
    }
    throw failure;
  }
}
