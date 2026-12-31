import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  copyRootFileSync,
  sameFileContentsSync,
  sameFileIdentity,
} from "@openclaw/fs-safe/advanced";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { backupNodeSqliteDatabase } from "./sqlite-backup.js";
import {
  markSqliteInspectionOperation,
  withSqliteInspectionOperation,
} from "./sqlite-error-diagnostics.js";
import { copySqliteFile } from "./sqlite-file-copy.js";
import { resolvePrivateSqliteSnapshotStagingRoot } from "./sqlite-private-directory.js";
import {
  cleanupFailedSnapshotPreparation,
  discardPreparedCopyPayload,
  preparationCleanupError,
  publishPreparedCopy,
  removeTempDirectory,
  removeTempDirectoryAsync,
  retainSnapshotWork,
} from "./sqlite-readonly-location-cleanup.js";
import type {
  AsyncPreparedSqliteReadOnlyLocation,
  PreparedSqliteReadOnlyLocation,
  SqliteSnapshotDestination,
} from "./sqlite-readonly-location.types.js";
import type { SqliteSnapshotChangeReason } from "./sqlite-snapshot-diagnostics.js";
import type { SqliteFileContent } from "./sqlite-snapshot-file.js";
import {
  MAX_SNAPSHOT_ATTEMPTS,
  SQLITE_SOURCE_READ_BUSY_TIMEOUT_MS,
  assertSqliteSnapshotSpace,
  waitForSnapshotRetrySync,
} from "./sqlite-snapshot-policy.js";
import {
  createSqliteSnapshotStagingDirectory,
  createSqliteSnapshotStagingDirectorySync,
  sqliteSnapshotStagingError,
} from "./sqlite-snapshot-staging.js";
import { prepareSqliteWalPrefixCopy } from "./sqlite-snapshot-wal-prefix.js";
import { assertDatabaseFileIdentity, type DatabaseFileIdentity } from "./sqlite-worker-identity.js";

const SQLITE_HEADER_BYTES = 20;
const SQLITE_READONLY_RESULT_CODE = 8;
const SQLITE_RESULT_CODE_MASK = 0xff;
const SQLITE_JOURNAL_MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);

type PinnedFile = {
  descriptor: number;
  identity: BigIntStats;
  pathname: string;
};

type SourceSidecars = {
  journal: boolean;
  shm: boolean;
  wal: boolean;
};

type SourceJournalMode = "empty" | "rollback" | "unknown" | "wal";
export class SqliteSourceChangedError extends Error {
  constructor(
    readonly reason: SqliteSnapshotChangeReason,
    options?: ErrorOptions & { attempts?: number },
  ) {
    super(
      options?.attempts
        ? `SQLite source did not stabilize (reason=${reason}, attempts=${options.attempts}) after ${options.attempts} read-only inspection attempts. Wait a moment for write activity to settle, then retry the inspection`
        : `SQLite source changed during read-only inspection (reason=${reason})`,
      options,
    );
  }
}

function statIfPresent(pathname: string): BigIntStats | undefined {
  try {
    return fs.statSync(pathname, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw markSqliteInspectionOperation(error, "source");
  }
}

export function readSourceSidecars(pathname: string): SourceSidecars {
  return {
    journal: Boolean(statIfPresent(`${pathname}-journal`)),
    shm: Boolean(statIfPresent(`${pathname}-shm`)),
    wal: Boolean(statIfPresent(`${pathname}-wal`)),
  };
}

function openPinnedFile(
  pathname: string,
  expectedSourceIdentity?: DatabaseFileIdentity,
): PinnedFile {
  let descriptor: number;
  try {
    descriptor = fs.openSync(pathname, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new SqliteSourceChangedError("source-disappeared");
    }
    throw markSqliteInspectionOperation(error, "source");
  }
  try {
    const identity = fs.fstatSync(descriptor, { bigint: true });
    if (expectedSourceIdentity) {
      assertDatabaseFileIdentity(identity, expectedSourceIdentity);
    }
    const current = statIfPresent(pathname);
    if (!identity.isFile() || !current?.isFile() || !sameFileIdentity(identity, current)) {
      throw new SqliteSourceChangedError("source-identity-changed");
    }
    return { descriptor, identity, pathname };
  } catch (error) {
    fs.closeSync(descriptor);
    throw markSqliteInspectionOperation(error, "source");
  }
}

export function readSourceJournalMode(
  pathname: string,
  expectedSourceIdentity?: DatabaseFileIdentity,
): SourceJournalMode {
  const source = openPinnedFile(pathname, expectedSourceIdentity);
  try {
    const header = Buffer.alloc(SQLITE_HEADER_BYTES);
    const bytesRead = withSqliteInspectionOperation("source", () =>
      fs.readSync(source.descriptor, header, 0, header.length, 0),
    );
    assertPinnedIdentityUnchanged(source);
    if (bytesRead === 0) {
      return "empty";
    }
    if (
      bytesRead !== header.length ||
      header.subarray(0, 16).toString("utf8") !== "SQLite format 3\u0000"
    ) {
      return "unknown";
    }
    return header[18] === 2 || header[19] === 2 ? "wal" : "rollback";
  } finally {
    fs.closeSync(source.descriptor);
  }
}

function assertPinnedIdentityUnchanged(file: PinnedFile): void {
  const opened = withSqliteInspectionOperation("source", () =>
    fs.fstatSync(file.descriptor, { bigint: true }),
  );
  const current = statIfPresent(file.pathname);
  if (
    !opened.isFile() ||
    !current?.isFile() ||
    !sameFileIdentity(file.identity, opened) ||
    !sameFileIdentity(file.identity, current)
  ) {
    throw new SqliteSourceChangedError("source-identity-changed");
  }
}

export function copySourceFile(
  sourcePath: string,
  targetPath: string,
  expectedSourceIdentity?: DatabaseFileIdentity,
): void {
  const source = openPinnedFile(sourcePath, expectedSourceIdentity);
  try {
    let physicalSourcePath: string;
    try {
      physicalSourcePath = fs.realpathSync.native(sourcePath);
    } catch (error) {
      if (extractErrorCode(error) === "ENOENT") {
        throw new SqliteSourceChangedError("source-disappeared", { cause: error });
      }
      throw markSqliteInspectionOperation(error, "source");
    }
    const target = copyRootFileSync({
      source: { rootPath: path.dirname(physicalSourcePath), absolutePath: physicalSourcePath },
      destination: { rootPath: path.dirname(targetPath), absolutePath: targetPath },
      expectedSourceIdentity: source.identity,
      sourceHardlinks: "allow",
      clone: "never",
      mode: 0o600,
    });
    try {
      fs.fsyncSync(target.fd);
      assertPinnedIdentityUnchanged(source);
    } finally {
      target.close();
    }
  } finally {
    fs.closeSync(source.descriptor);
  }
}

function sourceMatchesCopy(
  sourcePath: string,
  copyPath: string,
  expectedSourceIdentity?: DatabaseFileIdentity,
): boolean {
  const source = openPinnedFile(sourcePath, expectedSourceIdentity);
  try {
    const copy = fs.openSync(copyPath, "r");
    try {
      if (!fs.fstatSync(copy).isFile()) {
        return false;
      }
      const equal = sameFileContentsSync(source.descriptor, copy);
      assertPinnedIdentityUnchanged(source);
      return equal;
    } finally {
      fs.closeSync(copy);
    }
  } finally {
    fs.closeSync(source.descriptor);
  }
}

function assertExpectedSidecars(pathname: string, expected: SourceSidecars): void {
  const current = readSourceSidecars(pathname);
  if (current.journal !== expected.journal || current.wal !== expected.wal) {
    throw new SqliteSourceChangedError("journal-state-changed");
  }
}

export function isSqliteReadOnlyError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
    const details = current as { cause?: unknown; errcode?: unknown };
    if (
      typeof details.errcode === "number" &&
      (details.errcode & SQLITE_RESULT_CODE_MASK) === SQLITE_READONLY_RESULT_CODE
    ) {
      return true;
    }
    current = details.cause;
  }
  return false;
}

export function requiresPrivateRollbackRecovery(pathname: string, error: unknown): boolean {
  return (
    isSqliteReadOnlyError(error) &&
    readSourceJournalMode(pathname) === "rollback" &&
    readSourceSidecars(pathname).journal
  );
}

function rollbackJournalReferencesSuperJournal(journalPath: string): boolean {
  const descriptor = fs.openSync(journalPath, "r");
  try {
    const size = fs.fstatSync(descriptor).size;
    if (size < 16) {
      return false;
    }
    const trailer = Buffer.allocUnsafe(16);
    if (
      fs.readSync(descriptor, trailer, 0, trailer.length, size - trailer.length) !== trailer.length
    ) {
      return false;
    }
    const nameBytes = trailer.readUInt32BE(0);
    return (
      nameBytes > 0 && nameBytes <= size - 20 && trailer.subarray(8).equals(SQLITE_JOURNAL_MAGIC)
    );
  } finally {
    fs.closeSync(descriptor);
  }
}

function syncPrivateSnapshot(snapshotPath: string): void {
  const descriptor = fs.openSync(snapshotPath, "r+");
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function recoverPrivateJournalCopy(snapshotPath: string): void {
  if (rollbackJournalReferencesSuperJournal(`${snapshotPath}-journal`)) {
    throw new Error(
      `SQLite hot rollback journal references a super-journal and cannot be recovered privately: ${snapshotPath}`,
    );
  }
  const snapshot = openNodeSqliteDatabase(snapshotPath);
  try {
    snapshot.exec("PRAGMA busy_timeout = 30000; PRAGMA trusted_schema = OFF;");
    snapshot.prepare("PRAGMA schema_version;").get();
  } finally {
    snapshot.close();
  }
  fs.rmSync(`${snapshotPath}-journal`, { force: true });
  syncPrivateSnapshot(snapshotPath);
}

type CopyRequest = {
  sourcePath: string;
  targetPath: string;
  expectedSourceIdentity?: DatabaseFileIdentity;
};

function* createStableReadOnlyCopyInTempDirectory(
  pathname: string,
  journalMode: SourceJournalMode,
  existingTempDir?: string,
  stagingRoot = existingTempDir
    ? path.dirname(existingTempDir)
    : resolvePrivateSqliteSnapshotStagingRoot(),
  expectedSourceIdentity?: DatabaseFileIdentity,
  expectedSourceContent?: SqliteFileContent,
): Generator<CopyRequest, PreparedSqliteReadOnlyLocation, void> {
  let tempDir = existingTempDir;
  try {
    tempDir ??= createSqliteSnapshotStagingDirectorySync(stagingRoot);
    assertSqliteSnapshotSpace(pathname, tempDir);
    const snapshotPath = path.join(tempDir, "database.sqlite.partial");
    if (process.platform !== "win32") {
      fs.chmodSync(tempDir, 0o700);
    }
    if (readSourceJournalMode(pathname, expectedSourceIdentity) !== journalMode) {
      throw new SqliteSourceChangedError("journal-mode-changed");
    }
    const sidecars = readSourceSidecars(pathname);
    let copiedWalPrefix = false;
    if (journalMode === "wal" && sidecars.wal && !sidecars.journal) {
      const walPath = `${pathname}-wal`;
      const wal = openPinnedFile(walPath);
      try {
        const copyPrefix = prepareSqliteWalPrefixCopy(wal.descriptor, `${snapshotPath}-wal`, () =>
          sourceMatchesCopy(pathname, snapshotPath, expectedSourceIdentity),
        );
        if (copyPrefix) {
          yield { sourcePath: pathname, targetPath: snapshotPath, expectedSourceIdentity };
        }
        const copied = copyPrefix?.();
        assertPinnedIdentityUnchanged(wal);
        if (copied === false) {
          throw new SqliteSourceChangedError("wal-copy-unstable");
        }
        copiedWalPrefix = copied === true;
      } finally {
        fs.closeSync(wal.descriptor);
      }
    }
    const sidecarSuffixes = [
      ...(sidecars.journal ? ["-journal"] : []),
      ...(sidecars.wal ? ["-wal"] : []),
    ];
    if (copiedWalPrefix) {
      assertExpectedSidecars(pathname, sidecars);
    } else if (sidecarSuffixes.length > 0) {
      for (const suffix of sidecarSuffixes) {
        yield { sourcePath: `${pathname}${suffix}`, targetPath: `${snapshotPath}${suffix}` };
      }
      yield { sourcePath: pathname, targetPath: snapshotPath, expectedSourceIdentity };
      if (!sourceMatchesCopy(pathname, snapshotPath, expectedSourceIdentity)) {
        throw new SqliteSourceChangedError("main-changed-during-copy");
      }
      for (const suffix of sidecarSuffixes) {
        if (!sourceMatchesCopy(`${pathname}${suffix}`, `${snapshotPath}${suffix}`)) {
          throw new SqliteSourceChangedError(
            suffix === "-wal" ? "wal-changed-during-copy" : "rollback-journal-changed-during-copy",
          );
        }
      }
      assertExpectedSidecars(pathname, sidecars);
    } else {
      yield { sourcePath: pathname, targetPath: snapshotPath, expectedSourceIdentity };
      assertExpectedSidecars(pathname, sidecars);
      const mainUnchanged =
        expectedSourceContent !== undefined ||
        sourceMatchesCopy(pathname, snapshotPath, expectedSourceIdentity);
      assertExpectedSidecars(pathname, sidecars);
      if (!mainUnchanged) {
        throw new SqliteSourceChangedError("main-changed-during-copy");
      }
    }

    if (readSourceJournalMode(pathname, expectedSourceIdentity) !== journalMode) {
      throw new SqliteSourceChangedError("journal-mode-changed");
    }
    if (
      expectedSourceContent &&
      (sidecars.journal || (sidecars.wal && fs.statSync(`${snapshotPath}-wal`).size !== 0))
    ) {
      throw new SqliteSourceChangedError("recovery-data-appeared");
    }
    if (sidecars.journal) {
      recoverPrivateJournalCopy(snapshotPath);
    }
    return publishPreparedCopy(tempDir, expectedSourceContent);
  } catch (error) {
    const stagingError = tempDir
      ? sqliteSnapshotStagingError(tempDir, error, false, pathname)
      : error;
    if (tempDir && existingTempDir === undefined) {
      const errors: unknown[] = [stagingError];
      if (!removeTempDirectory(tempDir, (cleanupError) => errors.push(cleanupError))) {
        throw preparationCleanupError(errors, "SQLite snapshot preparation");
      }
    }
    throw stagingError;
  }
}

function copyPreparedLocationSync(
  steps: Generator<CopyRequest, PreparedSqliteReadOnlyLocation, void>,
): PreparedSqliteReadOnlyLocation {
  let step = steps.next();
  while (!step.done) {
    try {
      const { sourcePath, targetPath, expectedSourceIdentity } = step.value;
      copySourceFile(sourcePath, targetPath, expectedSourceIdentity);
    } catch (error) {
      step = steps.throw(error);
      continue;
    }
    step = steps.next();
  }
  return step.value;
}

async function copyPreparedLocation(
  steps: Generator<CopyRequest, PreparedSqliteReadOnlyLocation, void>,
): Promise<PreparedSqliteReadOnlyLocation> {
  let step = steps.next();
  while (!step.done) {
    try {
      const { sourcePath, targetPath, expectedSourceIdentity } = step.value;
      const source = openPinnedFile(sourcePath, expectedSourceIdentity);
      try {
        await copySqliteFile(sourcePath, targetPath, source.identity, { clone: "never" });
      } finally {
        try {
          assertPinnedIdentityUnchanged(source);
        } finally {
          fs.closeSync(source.descriptor);
        }
      }
    } catch (error) {
      step = steps.throw(error);
      continue;
    }
    step = steps.next();
  }
  return step.value;
}

async function createStableReadOnlyCopy(
  pathname: string,
  journalMode: Exclude<SourceJournalMode, "unknown">,
  stagingRoot?: SqliteSnapshotDestination,
  signal?: AbortSignal,
): Promise<PreparedSqliteReadOnlyLocation> {
  const tempDir =
    typeof stagingRoot === "object"
      ? stagingRoot.directory
      : await createSqliteSnapshotStagingDirectory(stagingRoot, false, signal);
  try {
    return await copyPreparedLocation(
      createStableReadOnlyCopyInTempDirectory(pathname, journalMode, tempDir),
    );
  } catch (error) {
    return cleanupFailedSnapshotPreparation(
      tempDir,
      error,
      "SQLite snapshot preparation",
      typeof stagingRoot === "object",
    );
  }
}

export async function createOnlineReadOnlyBackup(
  pathname: string,
  stagingRoot?: SqliteSnapshotDestination,
  signal?: AbortSignal,
  onProgress?: (progress: import("node:sqlite").BackupProgressInfo) => void,
  captureSource?: (begin: () => void, rollback: () => void) => Promise<void>,
): Promise<PreparedSqliteReadOnlyLocation> {
  const tempDir =
    typeof stagingRoot === "object"
      ? stagingRoot.directory
      : await createSqliteSnapshotStagingDirectory(stagingRoot, false, signal);
  const snapshotPath = path.join(tempDir, "database.sqlite.partial");
  try {
    if (process.platform !== "win32") {
      fs.chmodSync(tempDir, 0o700);
    }
    const source = withSqliteInspectionOperation("source", () =>
      openNodeSqliteDatabase(pathname, { readOnly: true }),
    );
    try {
      source.exec(
        `PRAGMA busy_timeout = ${SQLITE_SOURCE_READ_BUSY_TIMEOUT_MS}; PRAGMA trusted_schema = OFF;`,
      );
      const begin = () => {
        source.exec("BEGIN;");
        source.prepare("PRAGMA schema_version;").get();
      };
      const rollback = () => {
        if (source.isTransaction) {
          source.exec("ROLLBACK;");
        }
      };
      if (captureSource) {
        await captureSource(begin, rollback);
      } else {
        begin();
      }
      assertSqliteSnapshotSpace(source, tempDir);
      await retainSnapshotWork(backupNodeSqliteDatabase(source, snapshotPath, onProgress));
      source.exec("ROLLBACK;");
    } finally {
      if (source.isOpen) {
        source.close();
      }
    }
    syncPrivateSnapshot(snapshotPath);
    return publishPreparedCopy(tempDir);
  } catch (error) {
    const stagingError = sqliteSnapshotStagingError(tempDir, error, false, pathname);
    return cleanupFailedSnapshotPreparation(
      tempDir,
      stagingError,
      "SQLite online backup",
      typeof stagingRoot === "object",
    );
  }
}

async function prepareReadOnlySourceInProcess(
  pathname: string,
  stagingRoot?: SqliteSnapshotDestination,
  signal?: AbortSignal,
  onProgress?: (progress: import("node:sqlite").BackupProgressInfo) => void,
): Promise<PreparedSqliteReadOnlyLocation> {
  signal?.throwIfAborted();
  const canonicalPath = fs.realpathSync.native(pathname);
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    try {
      const journalMode = readSourceJournalMode(canonicalPath);
      const sidecars = readSourceSidecars(canonicalPath);
      let prepared: PreparedSqliteReadOnlyLocation;
      if (journalMode === "empty" || (journalMode === "wal" && (!sidecars.wal || !sidecars.shm))) {
        prepared = await createStableReadOnlyCopy(canonicalPath, journalMode, stagingRoot, signal);
      } else {
        try {
          prepared = await createOnlineReadOnlyBackup(
            canonicalPath,
            stagingRoot,
            signal,
            onProgress,
          );
        } catch (error) {
          signal?.throwIfAborted();
          if (
            error instanceof AggregateError ||
            !requiresPrivateRollbackRecovery(canonicalPath, error)
          ) {
            throw error;
          }
          prepared = await createStableReadOnlyCopy(canonicalPath, "rollback", stagingRoot, signal);
        }
      }
      return prepared;
    } catch (error) {
      if (!(error instanceof SqliteSourceChangedError) || attempt + 1 >= MAX_SNAPSHOT_ATTEMPTS) {
        throw error;
      }
    }
  }
}

function* prepareArtifactPreservingCopy(
  pathname: string,
  stagingRoot?: SqliteSnapshotDestination,
  expectedSourceIdentity?: DatabaseFileIdentity,
  expectedSourceContent?: SqliteFileContent,
): Generator<CopyRequest, PreparedSqliteReadOnlyLocation, void> {
  const canonicalPath = fs.realpathSync.native(pathname);
  for (let attempt = 0; ; attempt += 1) {
    try {
      const journalMode = readSourceJournalMode(canonicalPath, expectedSourceIdentity);
      return yield* createStableReadOnlyCopyInTempDirectory(
        canonicalPath,
        journalMode,
        typeof stagingRoot === "object" ? stagingRoot.directory : undefined,
        typeof stagingRoot === "string" ? stagingRoot : undefined,
        expectedSourceIdentity,
        expectedSourceContent,
      );
    } catch (error) {
      if (typeof stagingRoot === "object") {
        discardPreparedCopyPayload(stagingRoot.directory, error);
      }
      if (!(error instanceof SqliteSourceChangedError)) {
        throw error;
      }
      if (attempt + 1 >= MAX_SNAPSHOT_ATTEMPTS) {
        throw new SqliteSourceChangedError(error.reason, {
          cause: error,
          attempts: MAX_SNAPSHOT_ATTEMPTS,
        });
      }
      waitForSnapshotRetrySync(attempt);
    }
  }
}

export function prepareSqliteReadOnlyLocationSyncInProcess(
  pathname: string,
  stagingRoot?: SqliteSnapshotDestination,
  expectedSourceIdentity?: DatabaseFileIdentity,
  expectedSourceContent?: SqliteFileContent,
): PreparedSqliteReadOnlyLocation {
  return copyPreparedLocationSync(
    prepareArtifactPreservingCopy(
      pathname,
      stagingRoot,
      expectedSourceIdentity,
      expectedSourceContent,
    ),
  );
}

const LIVE_WRITER_CHANGES: ReadonlySet<SqliteSnapshotChangeReason> = new Set([
  "wal-copy-unstable",
  "main-changed-during-copy",
  "wal-changed-during-copy",
]);

export async function prepareSqliteReadOnlyCopyInProcess(
  pathname: string,
  stagingRoot?: SqliteSnapshotDestination,
  expectedSourceIdentity?: DatabaseFileIdentity,
  options?: { copyOnly?: boolean },
): Promise<PreparedSqliteReadOnlyLocation> {
  try {
    return await copyPreparedLocation(
      prepareArtifactPreservingCopy(pathname, stagingRoot, expectedSourceIdentity),
    );
  } catch (error) {
    if (
      options?.copyOnly ||
      !(error instanceof SqliteSourceChangedError) ||
      !LIVE_WRITER_CHANGES.has(error.reason)
    ) {
      throw error;
    }
    const canonicalPath = fs.realpathSync.native(pathname);
    const source = openPinnedFile(canonicalPath, expectedSourceIdentity);
    try {
      const sidecars = readSourceSidecars(canonicalPath);
      if (
        readSourceJournalMode(canonicalPath, expectedSourceIdentity) !== "wal" ||
        !sidecars.wal ||
        !sidecars.shm ||
        sidecars.journal
      ) {
        throw error;
      }
      const prepared = await createOnlineReadOnlyBackup(canonicalPath, stagingRoot);
      try {
        assertPinnedIdentityUnchanged(source);
      } catch (identityError) {
        prepared.cleanup();
        throw identityError;
      }
      return prepared;
    } finally {
      fs.closeSync(source.descriptor);
    }
  }
}

export function prepareSqliteReadOnlyLocationInProcess(
  pathname: string,
  stagingRoot?: SqliteSnapshotDestination,
  signal?: AbortSignal,
  onProgress?: (progress: import("node:sqlite").BackupProgressInfo) => void,
) {
  signal?.throwIfAborted();
  return prepareReadOnlySourceInProcess(pathname, stagingRoot, signal, onProgress);
}

export function prepareSqliteReadOnlyLocationFromOwnedDatabase(
  database: DatabaseSync,
  assertCurrent: () => void,
  signal: AbortSignal | undefined,
  cleanupMode: "async",
): Promise<AsyncPreparedSqliteReadOnlyLocation>;
export function prepareSqliteReadOnlyLocationFromOwnedDatabase(
  database: DatabaseSync,
  assertCurrent: () => void,
  signal?: AbortSignal,
): Promise<PreparedSqliteReadOnlyLocation>;
export async function prepareSqliteReadOnlyLocationFromOwnedDatabase(
  database: DatabaseSync,
  assertCurrent: () => void,
  signal?: AbortSignal,
  cleanupMode?: "async",
): Promise<PreparedSqliteReadOnlyLocation> {
  const assertReady = () => {
    signal?.throwIfAborted();
    assertCurrent();
    if (!database.isOpen || database.isTransaction) {
      throw new Error("SQLite inspection requires an open owner outside a transaction");
    }
  };
  assertReady();
  const directory = await createSqliteSnapshotStagingDirectory(
    undefined,
    false,
    signal,
    cleanupMode === "async",
  );
  try {
    assertReady();
    assertSqliteSnapshotSpace(database, directory);
    const location = path.join(directory, "database.sqlite.partial");
    await retainSnapshotWork(backupNodeSqliteDatabase(database, location));
    signal?.throwIfAborted();
    assertCurrent();
    return publishPreparedCopy(directory);
  } catch (error) {
    const errors: unknown[] = [error];
    const removed = await removeTempDirectoryAsync(directory, (cleanupError) =>
      errors.push(cleanupError),
    );
    if (!removed && cleanupMode === "async") {
      throw preparationCleanupError(errors, "Owned SQLite snapshot preparation");
    }
    throw error;
  }
}
