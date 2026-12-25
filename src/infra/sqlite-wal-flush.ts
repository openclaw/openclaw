import { once } from "node:events";
import fs from "node:fs";
import { Worker } from "node:worker_threads";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { hasErrnoCode } from "./errno.js";
import { formatErrorMessage } from "./errors.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerThreadExecArgv,
  resolveRuntimeWorkerUrl,
} from "./runtime-worker-url.js";

const SQLITE_WAL_FLUSH_MIN_BYTES = 4 * 1024 * 1024;
const WAL_HEADER_BYTES = 32;
const WAL_FRAME_HEADER_BYTES = 24;
const WAL_SALT_BYTES = 8;

// https://sqlite.org/fileformat2.html#walformat: only frames carrying the header's salts are live,
// so the file's size alone overstates a log that SQLite has already restarted.
function isSqliteWalLarge(walPath: string): boolean {
  const fd = fs.openSync(walPath, "r");
  try {
    const header = Buffer.alloc(WAL_HEADER_BYTES);
    if (fs.readSync(fd, header, 0, WAL_HEADER_BYTES, 0) !== WAL_HEADER_BYTES) {
      return false;
    }
    const frameBytes = WAL_FRAME_HEADER_BYTES + header.readUInt32BE(8);
    const frame = Math.floor(SQLITE_WAL_FLUSH_MIN_BYTES / frameBytes);
    const salts = Buffer.alloc(WAL_SALT_BYTES);
    const position = WAL_HEADER_BYTES + frame * frameBytes + 8;
    return (
      fs.readSync(fd, salts, 0, WAL_SALT_BYTES, position) === WAL_SALT_BYTES &&
      salts.equals(header.subarray(16, 24))
    );
  } finally {
    fs.closeSync(fd);
  }
}

async function runFlushWorker(databasePath: string): Promise<void> {
  const url = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.sqliteWalFlush);
  const worker = new Worker(url, {
    workerData: databasePath,
    execArgv: resolveRuntimeWorkerThreadExecArgv(url),
  });
  const [code] = await once(worker, "exit");
  if (code !== 0) {
    throw new Error(`SQLite log flush worker exited with code ${code}`);
  }
}

export function flushLargeSqliteWal(databasePath: string): Promise<void> | undefined {
  const report = (error: unknown) => {
    if (!hasErrnoCode(error, "ENOENT")) {
      createSubsystemLogger("infra/sqlite-wal").warn(
        `SQLite log flush failed: ${formatErrorMessage(error)}`,
      );
    }
  };
  try {
    const physicalPath = fs.realpathSync.native(databasePath);
    return isSqliteWalLarge(`${physicalPath}-wal`)
      ? runFlushWorker(physicalPath).catch(report)
      : undefined;
  } catch (error) {
    report(error);
    return undefined;
  }
}
