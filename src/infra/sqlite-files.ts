import fs from "node:fs";
import path from "node:path";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { openRootFileSync } from "./boundary-file-read.js";
import { sha256FileSync } from "./crypto-digest.js";
import { openRawFileSnapshotSync } from "./file-descriptor.js";

const SQLITE_DATABASE_FILE_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;
export const SQLITE_SIDECAR_SUFFIXES = SQLITE_DATABASE_FILE_SUFFIXES.slice(1);
const SQLITE_WAL_HEADER_BYTES = 32;
const APPLE_DOUBLE_MAGIC = Buffer.from([0x00, 0x05, 0x16, 0x07]);

export function isAppleDoubleMetadataFile(
  pathname: string,
  raw?: { path: Buffer; identity: fs.BigIntStats },
): boolean {
  const basename = path.basename(pathname);
  if (!basename.startsWith("._") || !basename.endsWith(".sqlite")) {
    return false;
  }
  const opened = raw
    ? openRawFileSnapshotSync(raw.path, raw.identity)
    : openRootFileSync({
        absolutePath: pathname,
        rootPath: path.dirname(pathname),
        boundaryLabel: "SQLite metadata directory",
        rejectHardlinks: false,
      });
  if (!opened.ok) {
    return false;
  }
  try {
    const header = Buffer.alloc(APPLE_DOUBLE_MAGIC.length);
    const bytesRead = fs.readSync(opened.fd, header, 0, header.length, 0);
    return bytesRead === header.length && header.equals(APPLE_DOUBLE_MAGIC);
  } catch {
    return false;
  } finally {
    fs.closeSync(opened.fd);
  }
}

const sqliteFilesLog = createSubsystemLogger("state/sqlite");

class SqliteOrphanedSidecarsError extends Error {
  constructor(pathname: string, sidecarPaths: string[], cause: unknown) {
    super(
      `SQLite database is missing at ${pathname}, and orphaned sidecars could not be copied: ${sidecarPaths.join(", ")}. ` +
        "Refusing to open because SQLite could delete orphan WAL or journal state. Preserve the sidecar bytes, restore the main database, and pair it with the matching sidecar before retrying.",
      { cause },
    );
    this.name = "SqliteOrphanedSidecarsError";
  }
}

type CopiedSqliteSidecar = {
  quarantinePath: string;
  sourcePath: string;
};

export function resolveSqliteDatabaseFilePaths(pathname: string): string[] {
  return SQLITE_DATABASE_FILE_SUFFIXES.map((suffix) => `${pathname}${suffix}`);
}

const SQLITE_HEADER_BYTES = 100;
const SQLITE_HEADER_WAL_VERSION_OFFSET = 18;

export function readOnlyOpenWouldCreateSqliteSidecars(pathname: string): boolean {
  if (fs.existsSync(`${pathname}-wal`) && fs.existsSync(`${pathname}-shm`)) {
    return false;
  }
  if (fs.existsSync(`${pathname}-journal`)) {
    return true;
  }
  const header = Buffer.alloc(SQLITE_HEADER_BYTES);
  const fd = fs.openSync(pathname, "r");
  try {
    if (fs.readSync(fd, header, 0, SQLITE_HEADER_BYTES, 0) < SQLITE_HEADER_BYTES) {
      return true;
    }
  } finally {
    fs.closeSync(fd);
  }
  return header[SQLITE_HEADER_WAL_VERSION_OFFSET] === 2;
}

export function hasOrphanedSqliteSidecars(pathname: string): boolean {
  return (
    !fs.existsSync(pathname) &&
    SQLITE_SIDECAR_SUFFIXES.some((suffix) => fs.existsSync(`${pathname}${suffix}`))
  );
}

function findMatchingOrphanedSidecarCopy(
  sourcePath: string,
  sourceSize: number,
): string | undefined {
  const directory = path.dirname(sourcePath);
  const prefix = `${path.basename(sourcePath)}.orphaned-`;
  const candidates = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith(prefix))
    .map((entry) => path.join(directory, entry.name))
    .filter((candidate) => fs.statSync(candidate).size === sourceSize);
  if (candidates.length === 0) {
    return undefined;
  }
  const sourceHash = sha256FileSync(sourcePath);
  for (const candidate of candidates) {
    if (sha256FileSync(candidate) === sourceHash) {
      return candidate;
    }
  }
  return undefined;
}

function copyOrphanedSidecar(sourcePath: string, epochMs: number): string {
  const basePath = `${sourcePath}.orphaned-${epochMs}`;
  for (let suffix = 0; ; suffix += 1) {
    const candidate = suffix === 0 ? basePath : `${basePath}-${suffix}`;
    try {
      fs.copyFileSync(sourcePath, candidate, fs.constants.COPYFILE_EXCL);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }
}

export function quarantineOrphanedSqliteSidecars(pathname: string): void {
  if (fs.existsSync(pathname)) {
    return;
  }
  const sidecars = [
    { path: `${pathname}-wal`, minimumBytes: SQLITE_WAL_HEADER_BYTES },
    { path: `${pathname}-journal`, minimumBytes: 0 },
  ].flatMap((sidecar) => {
    const stat = fs.statSync(sidecar.path, { throwIfNoEntry: false });
    return stat?.isFile() === true && stat.size > sidecar.minimumBytes
      ? [{ path: sidecar.path, size: stat.size }]
      : [];
  });
  if (sidecars.length === 0) {
    return;
  }

  const epochMs = Date.now();
  const copied: CopiedSqliteSidecar[] = [];
  try {
    for (const sidecar of sidecars) {
      if (findMatchingOrphanedSidecarCopy(sidecar.path, sidecar.size)) {
        continue;
      }
      const quarantinePath = copyOrphanedSidecar(sidecar.path, epochMs);
      copied.push({ quarantinePath, sourcePath: sidecar.path });
    }
  } catch (error) {
    throw new SqliteOrphanedSidecarsError(
      pathname,
      sidecars.map((sidecar) => sidecar.path),
      error,
    );
  }
  if (copied.length === 0) {
    return;
  }

  const copies = copied.map(
    ({ sourcePath, quarantinePath }) => `${sourcePath} -> ${quarantinePath}`,
  );
  sqliteFilesLog.warn(
    `SQLite database is missing at ${pathname}; copied orphaned sidecars: ${copies.join(", ")}. ` +
      "Committed frames could not be applied because the main database is missing. The bytes are preserved. Recovery requires restoring the main database and pairing it with the quarantined file.",
    {
      databasePath: pathname,
      copiedSidecars: copied,
    },
  );
}
