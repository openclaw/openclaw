// Prepares consistent private SQLite read-only snapshots.
import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  copyFileDescriptorSync,
  sameFileContentsSync,
  sameFileIdentity,
} from "@openclaw/fs-safe/advanced";
import { coerceErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { backupNodeSqliteDatabase } from "./sqlite-backup.js";
import { setSqliteBusyTimeout } from "./sqlite-busy-timeout.js";
import { withSqliteInspectionOperation } from "./sqlite-error-diagnostics.js";
import { copySqliteFile } from "./sqlite-file-copy.js";
import { createSqliteLifecycleAggregateError } from "./sqlite-lifecycle-errors.js";
import { resolvePrivateSqliteSnapshotStagingRoot } from "./sqlite-private-directory.js";
import {
  adoptPreparedLocation,
  removeTempDirectory,
  removeTempDirectoryAsync,
  retainSnapshotWork,
} from "./sqlite-readonly-location-cleanup.js";
import type {
  AsyncPreparedSqliteReadOnlyLocation,
  PreparedSqliteReadOnlyLocation,
} from "./sqlite-readonly-location.types.js";
import {
  readSqliteSchemaHeader,
  readSqliteSchemaHeaderFromSnapshot,
} from "./sqlite-schema-header.js";
import {
  createSnapshotAttemptReporter,
  MAX_SNAPSHOT_ATTEMPTS,
  waitForSnapshotRetrySync,
} from "./sqlite-snapshot-policy.js";
import {
  createSqliteSnapshotStagingDirectory,
  createSqliteSnapshotStagingDirectorySync,
  sqliteSnapshotStagingError,
} from "./sqlite-snapshot-staging.js";
import { prepareSqliteWalPrefixCopy } from "./sqlite-snapshot-wal-prefix.js";
import { withSqliteSourceReadDatabase } from "./sqlite-source-handle.js";
import { assertDatabaseFileIdentity, type DatabaseFileIdentity } from "./sqlite-worker-identity.js";

const SQLITE_HEADER_BYTES = 20;
const SQLITE_SOURCE_READ_BUSY_TIMEOUT_MS = 30_000;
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
export class SqliteSourceChangedError extends Error {}
class SqliteCopyContentChangedError extends SqliteSourceChangedError {}
class SqliteCopyNeverStabilizedError extends SqliteSourceChangedError {}

function statIfPresent(pathname: string): BigIntStats | undefined {
  try {
    return fs.statSync(pathname, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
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
      throw new SqliteSourceChangedError(`SQLite source disappeared: ${pathname}`);
    }
    throw error;
  }
  try {
    const identity = fs.fstatSync(descriptor, { bigint: true });
    if (expectedSourceIdentity) {
      assertDatabaseFileIdentity(identity, expectedSourceIdentity);
    }
    const current = statIfPresent(pathname);
    if (!identity.isFile() || !current?.isFile() || !sameFileIdentity(identity, current)) {
      throw new SqliteSourceChangedError(`SQLite source changed while opening: ${pathname}`);
    }
    return { descriptor, identity, pathname };
  } catch (error) {
    fs.closeSync(descriptor);
    throw error;
  }
}

export function readSourceJournalMode(
  pathname: string,
  expectedSourceIdentity?: DatabaseFileIdentity,
): SourceJournalMode {
  const source = openPinnedFile(pathname, expectedSourceIdentity);
  try {
    const header = Buffer.alloc(SQLITE_HEADER_BYTES);
    const bytesRead = fs.readSync(source.descriptor, header, 0, header.length, 0);
    const confirmedHeader = Buffer.alloc(SQLITE_HEADER_BYTES);
    const confirmedBytesRead = fs.readSync(
      source.descriptor,
      confirmedHeader,
      0,
      confirmedHeader.length,
      0,
    );
    assertPinnedIdentityUnchanged(source);
    if (bytesRead === 0 && confirmedBytesRead === 0) {
      return "empty";
    }
    if (
      bytesRead !== header.length ||
      confirmedBytesRead !== confirmedHeader.length ||
      !header.equals(confirmedHeader) ||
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
  const opened = fs.fstatSync(file.descriptor, { bigint: true });
  const current = statIfPresent(file.pathname);
  if (
    !opened.isFile() ||
    !current?.isFile() ||
    !sameFileIdentity(file.identity, opened) ||
    !sameFileIdentity(file.identity, current)
  ) {
    throw new SqliteSourceChangedError(`SQLite source changed while copying: ${file.pathname}`);
  }
}

function copySourceFile(
  sourcePath: string,
  targetPath: string,
  expectedSourceIdentity?: DatabaseFileIdentity,
): void {
  const source = openPinnedFile(sourcePath, expectedSourceIdentity);
  try {
    const target = fs.openSync(targetPath, "wx", 0o600);
    try {
      copyFileDescriptorSync(source.descriptor, target);
      fs.fsyncSync(target);
      assertPinnedIdentityUnchanged(source);
    } finally {
      fs.closeSync(target);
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
  // The WAL index is rebuilt privately; concurrent readers may recreate the source index.
  if (current.journal !== expected.journal || current.wal !== expected.wal) {
    throw new SqliteSourceChangedError(`SQLite journal state changed while copying: ${pathname}`);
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
    // Read the header cookie without parsing sqlite_schema; the consumer owns
    // diagnostics and authorized repair of malformed catalogs.
    snapshot.prepare("PRAGMA schema_version;").get();
  } finally {
    snapshot.close();
  }
  fs.rmSync(`${snapshotPath}-journal`, { force: true });
  syncPrivateSnapshot(snapshotPath);
}

function publishPreparedCopy(directory: string): PreparedSqliteReadOnlyLocation {
  const location = path.join(directory, "database.sqlite");
  for (const suffix of ["-wal", "-shm", "-journal", ""]) {
    const staged = `${location}.partial${suffix}`;
    if (fs.existsSync(staged)) {
      fs.renameSync(staged, `${location}${suffix}`);
    }
  }
  return adoptPreparedLocation(location, directory);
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
): Generator<CopyRequest, PreparedSqliteReadOnlyLocation, void> {
  let tempDir = existingTempDir;
  try {
    tempDir ??= createSqliteSnapshotStagingDirectorySync(stagingRoot);
    const snapshotPath = path.join(tempDir, "database.sqlite.partial");
    const firstPath = path.join(tempDir, "first");
    if (process.platform !== "win32") {
      fs.chmodSync(tempDir, 0o700);
    }
    if (readSourceJournalMode(pathname, expectedSourceIdentity) !== journalMode) {
      throw new SqliteSourceChangedError(`SQLite journal mode changed before copying: ${pathname}`);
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
          throw new SqliteCopyContentChangedError(
            `SQLite WAL generation changed while copying: ${pathname}`,
          );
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
      for (const suffix of sidecarSuffixes) {
        if (!sourceMatchesCopy(`${pathname}${suffix}`, `${snapshotPath}${suffix}`)) {
          const label = suffix === "-wal" ? "WAL" : "rollback journal";
          const ChangeError =
            suffix === "-wal" ? SqliteCopyContentChangedError : SqliteSourceChangedError;
          throw new ChangeError(`SQLite ${label} changed while copying: ${pathname}`);
        }
      }
      assertExpectedSidecars(pathname, sidecars);
    } else {
      yield { sourcePath: pathname, targetPath: firstPath, expectedSourceIdentity };
      assertExpectedSidecars(pathname, sidecars);
      const mainUnchanged = sourceMatchesCopy(pathname, firstPath, expectedSourceIdentity);
      assertExpectedSidecars(pathname, sidecars);
      if (!mainUnchanged) {
        throw new SqliteCopyContentChangedError(
          `SQLite main database changed while copying: ${pathname}`,
        );
      }
      fs.rmSync(snapshotPath, { force: true });
      fs.renameSync(firstPath, snapshotPath);
    }

    if (readSourceJournalMode(pathname, expectedSourceIdentity) !== journalMode) {
      throw new SqliteSourceChangedError(`SQLite journal mode changed while copying: ${pathname}`);
    }
    if (sidecars.journal) {
      // Journal filenames can coexist without activity. Let SQLite resolve the
      // verified private family; source recovery and sidecars remain untouched.
      recoverPrivateJournalCopy(snapshotPath);
    }
    return publishPreparedCopy(tempDir);
  } catch (error) {
    const stagingError = tempDir
      ? sqliteSnapshotStagingError(tempDir, error, false, pathname)
      : error;
    if (tempDir && existingTempDir === undefined) {
      removeTempDirectory(tempDir);
    }
    throw stagingError;
  }
}

// Both drivers execute the same family coherence checks. Raw descriptor work
// belongs in an isolated child or beside a source with no live native handles.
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
        await copySqliteFile(sourcePath, targetPath, source.identity);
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

function preparationCleanupError(errors: unknown[], operation: string): AggregateError {
  return createSqliteLifecycleAggregateError(
    errors,
    `${operation} and cleanup failed: ${coerceErrorMessage(errors[0])}`,
    errors[0],
  );
}

async function createStableReadOnlyCopy(
  pathname: string,
  journalMode: Exclude<SourceJournalMode, "unknown">,
  stagingRoot?: string,
  signal?: AbortSignal,
): Promise<PreparedSqliteReadOnlyLocation> {
  const tempDir = await createSqliteSnapshotStagingDirectory(stagingRoot, false, signal);
  try {
    return await copyPreparedLocation(
      createStableReadOnlyCopyInTempDirectory(pathname, journalMode, tempDir),
    );
  } catch (error) {
    const errors: unknown[] = [error];
    const removed = await removeTempDirectoryAsync(tempDir, (cleanupError) =>
      errors.push(cleanupError),
    );
    if (!removed) {
      throw preparationCleanupError(errors, "SQLite snapshot preparation");
    }
    throw error;
  }
}

/** Native reads may create WAL-index files; callers need an isolated child or a private source. */
export async function createOnlineReadOnlyBackup(
  pathname: string,
  stagingRoot?: string,
  signal?: AbortSignal,
  onProgress?: (progress: import("node:sqlite").BackupProgressInfo) => void,
): Promise<PreparedSqliteReadOnlyLocation> {
  const tempDir = await createSqliteSnapshotStagingDirectory(stagingRoot, false, signal);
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
        `PRAGMA busy_timeout = ${SQLITE_SOURCE_READ_BUSY_TIMEOUT_MS}; PRAGMA trusted_schema = OFF; BEGIN;`,
      );
      source.prepare("PRAGMA schema_version;").get();
      await retainSnapshotWork(backupNodeSqliteDatabase(source, snapshotPath, onProgress));
      source.exec("ROLLBACK;");
    } finally {
      if (source.isOpen) {
        source.close();
      }
    }
    const snapshot = openNodeSqliteDatabase(snapshotPath);
    try {
      snapshot.exec("PRAGMA journal_mode = DELETE;");
    } finally {
      snapshot.close();
    }
    syncPrivateSnapshot(snapshotPath);
    return publishPreparedCopy(tempDir);
  } catch (error) {
    const stagingError = sqliteSnapshotStagingError(tempDir, error, false, pathname);
    const errors: unknown[] = [stagingError];
    const removed = await removeTempDirectoryAsync(tempDir, (cleanupError) =>
      errors.push(cleanupError),
    );
    if (!removed) {
      throw preparationCleanupError(errors, "SQLite online backup");
    }
    throw stagingError;
  }
}

/**
 * Active rollback and WAL state use SQLite's locking and backup protocol.
 * Crash residue that cannot be opened read-only is copied and recovered
 * privately so inspection never mutates coordination files beside the source.
 * In-process reads require drained source handles or a separate child: source
 * close() must not release another live SQLite owner's POSIX locks.
 */
async function prepareReadOnlySourceInProcess(
  pathname: string,
  stagingRoot?: string,
  signal?: AbortSignal,
  onProgress?: (progress: import("node:sqlite").BackupProgressInfo) => void,
): Promise<PreparedSqliteReadOnlyLocation> {
  signal?.throwIfAborted();
  const canonicalPath = fs.realpathSync.native(pathname);
  const report = createSnapshotAttemptReporter(canonicalPath);
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    let operation: "raw-copy" | "online-backup" = "online-backup";
    try {
      const journalMode = readSourceJournalMode(canonicalPath);
      const sidecars = readSourceSidecars(canonicalPath);
      let prepared: PreparedSqliteReadOnlyLocation;
      if (journalMode === "empty" || (journalMode === "wal" && (!sidecars.wal || !sidecars.shm))) {
        // Incomplete inactive families need one private recovery copy so opening
        // SQLite cannot create or recover coordination files beside the source.
        operation = "raw-copy";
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
            !isSqliteReadOnlyError(error) ||
            readSourceJournalMode(canonicalPath) !== "rollback" ||
            !readSourceSidecars(canonicalPath).journal
          ) {
            throw error;
          }
          // Hot rollback recovery must operate on private files. A native
          // read-only open refuses before backup starts, so this is the only copy.
          operation = "raw-copy";
          prepared = await createStableReadOnlyCopy(canonicalPath, "rollback", stagingRoot, signal);
        }
      }
      report(operation, "success", prepared);
      return prepared;
    } catch (error) {
      if (!(error instanceof SqliteSourceChangedError) || attempt + 1 >= MAX_SNAPSHOT_ATTEMPTS) {
        report(operation, "error", undefined, error);
        throw error;
      }
      // An inactive family can become active while its private copy is prepared.
      // Cleanup has settled; classify the current family again so a live WAL
      // writer uses the native backup protocol on the next attempt.
    }
  }
}

function* prepareArtifactPreservingCopy(
  pathname: string,
  stagingRoot?: string,
  expectedSourceIdentity?: DatabaseFileIdentity,
): Generator<CopyRequest, PreparedSqliteReadOnlyLocation, void> {
  const canonicalPath = fs.realpathSync.native(pathname);
  let lastChange: Error | undefined;
  let onlyContentChanges = true;
  for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt += 1) {
    try {
      const journalMode = readSourceJournalMode(canonicalPath, expectedSourceIdentity);
      // Stable malformed bytes still belong to SQLite's diagnostic path. The
      // private copy checks bytes, sidecars, and mode before a reader opens it.
      return yield* createStableReadOnlyCopyInTempDirectory(
        canonicalPath,
        journalMode,
        undefined,
        stagingRoot,
        expectedSourceIdentity,
      );
    } catch (error) {
      if (!(error instanceof SqliteSourceChangedError)) {
        throw error;
      }
      lastChange = error;
      onlyContentChanges &&= error instanceof SqliteCopyContentChangedError;
      waitForSnapshotRetrySync(attempt);
    }
  }
  const ChangeError = onlyContentChanges
    ? SqliteCopyNeverStabilizedError
    : SqliteSourceChangedError;
  throw new ChangeError(
    `SQLite source did not stabilize after ${MAX_SNAPSHOT_ATTEMPTS} read-only inspection attempts (the database may be under concurrent write activity): ${canonicalPath}. Wait a moment for write activity to settle, then retry the inspection`,
    {
      cause: lastChange,
    },
  );
}

export function prepareSqliteReadOnlyLocationSyncInProcess(
  pathname: string,
  stagingRoot?: string,
  expectedSourceIdentity?: DatabaseFileIdentity,
): PreparedSqliteReadOnlyLocation {
  return copyPreparedLocationSync(
    prepareArtifactPreservingCopy(pathname, stagingRoot, expectedSourceIdentity),
  );
}

/** Artifact-preserving acquisition with native CoW where supported, in the isolated child. */
export async function prepareSqliteReadOnlyCopyInProcess(
  pathname: string,
  stagingRoot?: string,
  expectedSourceIdentity?: DatabaseFileIdentity,
): Promise<PreparedSqliteReadOnlyLocation> {
  try {
    return await copyPreparedLocation(
      prepareArtifactPreservingCopy(pathname, stagingRoot, expectedSourceIdentity),
    );
  } catch (error) {
    if (!(error instanceof SqliteCopyNeverStabilizedError)) {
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
      // Leave idle and crashed families on the byte-preserving path; only
      // sustained content changes in an indexed WAL family use native backup.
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

/** Fixed metadata inspection in the read-only child; no payload scan or backup
 * unless source journal state requires private recovery/artifact preservation. */
export async function inspectSqliteSchemaHeaderInProcess(
  pathname: string,
  stagingRoot?: string,
  agentSchemaVersionForOwnership?: number,
  preserveSourceArtifacts = false,
) {
  const canonicalPath = fs.realpathSync.native(pathname);
  if (preserveSourceArtifacts) {
    return readSqliteSchemaHeaderFromSnapshot(
      await prepareSqliteReadOnlyCopyInProcess(canonicalPath, stagingRoot),
      undefined,
      agentSchemaVersionForOwnership,
    );
  }
  const mode = readSourceJournalMode(canonicalPath);
  const sidecars = readSourceSidecars(canonicalPath);
  if (mode !== "wal" || (sidecars.wal && sidecars.shm)) {
    let readError: unknown;
    try {
      return withSqliteSourceReadDatabase(canonicalPath, "source", (database) => {
        try {
          setSqliteBusyTimeout(database, SQLITE_SOURCE_READ_BUSY_TIMEOUT_MS);
          return readSqliteSchemaHeader(database, agentSchemaVersionForOwnership);
        } catch (error) {
          readError = error;
          throw error;
        }
      });
    } catch (error) {
      // Only SQLite's recovery-required refusal permits private recovery.
      // Ordinary I/O, admission, and native close errors must stay failures.
      if (
        error !== readError ||
        !isSqliteReadOnlyError(error) ||
        !statIfPresent(`${canonicalPath}-journal`) ||
        readSourceJournalMode(canonicalPath) !== "rollback"
      ) {
        throw error;
      }
    }
  }
  // An incomplete WAL family would create source sidecars on native open.
  // The existing snapshot owner also handles hot rollback recovery privately.
  const prepared = await prepareReadOnlySourceInProcess(canonicalPath, stagingRoot);
  return readSqliteSchemaHeaderFromSnapshot(prepared, undefined, agentSchemaVersionForOwnership);
}

export function prepareSqliteReadOnlyLocationInProcess(
  pathname: string,
  stagingRoot?: string,
  signal?: AbortSignal,
  onProgress?: (progress: import("node:sqlite").BackupProgressInfo) => void,
) {
  signal?.throwIfAborted();
  return prepareReadOnlySourceInProcess(pathname, stagingRoot, signal, onProgress);
}

/** Snapshot the lifecycle owner's already-open native connection. Opening or
 * closing another source descriptor could release its process-wide POSIX locks.
 * Only the private destination is opened/closed here; the source owner retains it. */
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
