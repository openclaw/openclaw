import { open } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { hasErrnoCode } from "./errno.js";
import { formatErrorMessage } from "./errors.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerThreadExecArgv,
  resolveRuntimeWorkerUrl,
} from "./runtime-worker-url.js";
import {
  readDatabasePathIdentity,
  type DatabaseFileIdentity,
  type DatabasePathIdentity,
} from "./sqlite-worker-identity.js";

const SQLITE_WAL_FLUSH_MIN_BYTES = 4 * 1024 * 1024;
const WAL_HEADER_BYTES = 32;
const WAL_FRAME_HEADER_BYTES = 24;
const WAL_SALT_BYTES = 8;

type ReleaseFlush = (() => void) | undefined;

// https://sqlite.org/fileformat2.html#walformat: only frames carrying the header's salts are live,
// so the file's size alone overstates a log that SQLite has already restarted.
async function isSqliteWalLarge(walPath: string): Promise<boolean> {
  const file = await open(walPath, "r");
  try {
    const header = Buffer.alloc(WAL_HEADER_BYTES);
    if ((await file.read(header, 0, WAL_HEADER_BYTES, 0)).bytesRead !== WAL_HEADER_BYTES) {
      return false;
    }
    const frameBytes = WAL_FRAME_HEADER_BYTES + header.readUInt32BE(8);
    const frame = Math.floor(SQLITE_WAL_FLUSH_MIN_BYTES / frameBytes);
    const salts = Buffer.alloc(WAL_SALT_BYTES);
    const position = WAL_HEADER_BYTES + frame * frameBytes + 8;
    return (
      (await file.read(salts, 0, WAL_SALT_BYTES, position)).bytesRead === WAL_SALT_BYTES &&
      salts.equals(header.subarray(16, 24))
    );
  } finally {
    await file.close();
  }
}

async function runFlushWorker(database: DatabasePathIdentity): Promise<void> {
  const url = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.sqliteWalFlush);
  const worker = new Worker(url, {
    workerData: database,
    execArgv: resolveRuntimeWorkerThreadExecArgv(url),
  });
  let failure: Error | undefined;
  worker.once("error", (error) => {
    failure = toErrorObject(error, "SQLite log flush worker failed");
  });
  const code = await new Promise<number>((resolve) => {
    worker.once("exit", resolve);
  });
  if (failure) {
    throw failure;
  }
  if (code !== 0) {
    throw new Error(`SQLite log flush worker exited with code ${code}`);
  }
}

function reportFlushFailure(error: unknown): undefined {
  if (!hasErrnoCode(error, "ENOENT")) {
    createSubsystemLogger("infra/sqlite-wal").warn(
      `SQLite log flush failed: ${formatErrorMessage(error)}`,
    );
  }
}

async function findLargeWalDatabase(
  databasePath: string,
  expected: DatabaseFileIdentity | undefined,
): Promise<DatabasePathIdentity | undefined> {
  const database = await readDatabasePathIdentity(databasePath);
  if (
    expected &&
    (database.key !== expected.key ||
      (expected.birthtime !== undefined && database.birthtime !== expected.birthtime))
  ) {
    return undefined;
  }
  return (await isSqliteWalLarge(`${database.canonicalPath}-wal`)) ? database : undefined;
}

export async function flushLargeSqliteWal(
  databasePath: string,
  expected?: DatabaseFileIdentity,
  admit?: () => ReleaseFlush | Promise<ReleaseFlush>,
): Promise<void> {
  const database = await findLargeWalDatabase(databasePath, expected).catch(reportFlushFailure);
  if (!database) {
    return;
  }
  const release = await admit?.();
  if (admit && !release) {
    return;
  }
  try {
    await runFlushWorker(database).catch(reportFlushFailure);
  } finally {
    release?.();
  }
}
