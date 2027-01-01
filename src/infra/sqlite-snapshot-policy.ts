import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { formatDiskSpaceBytes, tryReadDiskSpace } from "./disk-space.js";
import { hasErrnoCode } from "./errno.js";
import { markSqliteInspectionOperation } from "./sqlite-error-diagnostics.js";
import { readSqliteImageSizeBytes } from "./sqlite-schema-catalog.js";

export const MAX_SNAPSHOT_ATTEMPTS = 10;
export const SQLITE_SOURCE_READ_BUSY_TIMEOUT_MS = 30_000;

const SNAPSHOT_RETRY_BASE_MS = 10;
const SNAPSHOT_RETRY_MAX_MS = 80;
const MAX_CLI_INSPECTION_SNAPSHOT_BYTES = 64 * 1024 * 1024;

export function sqliteSnapshotSourceFileSize(pathname: string): number {
  try {
    const stat = fs.statSync(pathname);
    return stat.isFile() ? stat.size : 0;
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return 0;
    }
    throw markSqliteInspectionOperation(error, "source");
  }
}

function sqliteSnapshotSourceSize(pathname: string): number {
  return ["", "-wal", "-journal"].reduce(
    (bytes, suffix) => bytes + sqliteSnapshotSourceFileSize(pathname + suffix),
    0,
  );
}

export function assertCliInspectionSnapshotSize(
  pathname: string,
  operation: string,
  recovery: string,
): void {
  const bytes = sqliteSnapshotSourceSize(pathname);
  if (bytes > MAX_CLI_INSPECTION_SNAPSHOT_BYTES) {
    throw new Error(
      `${operation} requires a frozen SQLite snapshot, but ${pathname} and its journals total ${formatDiskSpaceBytes(bytes)}. The snapshot limit is ${formatDiskSpaceBytes(MAX_CLI_INSPECTION_SNAPSHOT_BYTES)}. ${recovery}`,
    );
  }
}

export function assertSqliteSnapshotSpace(
  source: string | DatabaseSync,
  destination: string,
): void {
  const requiredBytes =
    typeof source === "string"
      ? sqliteSnapshotSourceSize(source)
      : readSqliteImageSizeBytes(source);
  const space = tryReadDiskSpace(destination);
  if (space && space.availableBytes < requiredBytes) {
    throw Object.assign(
      new Error(
        `SQLite read-only snapshot needs ${formatDiskSpaceBytes(requiredBytes)} (${requiredBytes} bytes) near ${destination}, but only ${formatDiskSpaceBytes(space.availableBytes)} (${space.availableBytes} bytes) is available. Free disk space before retrying.`,
      ),
      { code: "ENOSPC" },
    );
  }
}

export function waitForSnapshotRetrySync(attempt: number): void {
  const delayMs = Math.min(SNAPSHOT_RETRY_MAX_MS, SNAPSHOT_RETRY_BASE_MS * 2 ** attempt);
  if (delayMs > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
  }
}
