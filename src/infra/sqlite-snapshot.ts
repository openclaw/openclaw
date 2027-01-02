import fsSync, { type BigIntStats, type Stats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { sameFileIdentity, type FileIdentityStat } from "@openclaw/fs-safe/advanced";
import {
  getPublishFileExclusiveFailureDetails,
  isHardlinkFallbackError,
  pinDirectory,
  publishFileExclusive,
  requireDirectorySync,
  syncDirectory,
} from "./directory-durability.js";
import { formatErrorMessage } from "./errors.js";
import { readProcessMemory } from "./host-memory.js";
import { openNodeSqliteDatabase, resolveSqliteFilesystemPath } from "./node-sqlite.js";
import { retireSqliteDatabaseAdmissionForPath } from "./sqlite-database-admission.js";
import { copySqliteFile } from "./sqlite-file-copy.js";
import { resolveSqliteRowidAlias, sqliteIndexHintSql } from "./sqlite-index-access.js";
import { assertSqliteIntegrity } from "./sqlite-integrity.js";
import { createSqliteLifecycleAggregateError } from "./sqlite-lifecycle-errors.js";
import { captureSqliteMaintenanceIntegrity } from "./sqlite-maintenance-integrity.js";
import { createPrivateSqliteTempDirectory } from "./sqlite-private-directory.js";
import { captureSqlitePrivateSnapshotFamily } from "./sqlite-private-snapshot-fork.js";
import { withPreparedSqliteSnapshot } from "./sqlite-readonly-location-cleanup.js";
import {
  createOnlineReadOnlyBackup,
  prepareSqliteReadOnlyLocationInProcess,
  prepareSqliteReadOnlyCopyInProcess,
} from "./sqlite-readonly-location.js";
import { quoteSqliteIdentifier } from "./sqlite-schema-sql.js";
import { copyFileExclusive } from "./sqlite-snapshot-exclusive-copy.js";
import {
  assertExpectedContent,
  assertOpenFileIdentity,
  assertOpenFileIdentitySync,
  assertPublishedFileIdentitySync,
  hashOpenPublishedFile,
  hashPublishedFile,
  hashPublishedFileSync,
  removePublishedTargetIfOwned,
  sameFileStatFingerprint,
  type SqliteFileContent,
} from "./sqlite-snapshot-file.js";
import {
  assertRegularSourceFile,
  assertTargetAbsent,
  assertSynchronousCallbackResult,
} from "./sqlite-snapshot-preconditions.js";
import { removePublicationStagingDirectory } from "./sqlite-snapshot-publication-cleanup.js";
import {
  prepareSqliteReadOnlyLocation,
  withSqliteSnapshotSource,
} from "./sqlite-snapshot-source.js";
import type {
  CreateVerifiedSqliteSnapshotOptions,
  PublishedSqliteFileGuard,
  PublishVerifiedSqliteFileOptions,
  SqliteSnapshotSourceIndex,
  VerifiedSqliteSnapshot,
} from "./sqlite-snapshot.types.js";
import { readSqliteUserVersion } from "./sqlite-user-version.js";
import { configureSqliteSnapshotPragmas } from "./sqlite-wal.js";
import { readThreadDiskReadBytes } from "./thread-disk-io.js";

export type { SqliteSnapshotValidator } from "./sqlite-snapshot.types.js";

const SNAPSHOT_MMAP_BYTES = 256 * 1024 ** 2;

function hasSnapshotCacheHeadroom(unmeasuredSourceBytes = 0): boolean {
  const { availableBytes, limitBytes } = readProcessMemory();
  return (
    limitBytes > Number.MAX_SAFE_INTEGER &&
    (availableBytes ?? 0) >= Math.max(1024 ** 3, unmeasuredSourceBytes)
  );
}

const SNAPSHOT_CACHE_KIB = 16 * 1024;
const SNAPSHOT_INDEX_CACHE_KIB = 64 * 1024;
const INDEX_SAMPLE_STEPS = 512;
const MIN_INDEX_BACKTRACK = 256 * 1024;

function sampleInterleavedSpans(
  rows: Record<string, unknown>[],
  direction: "ASC" | "DESC",
  minRows: number,
  maxRows: number,
): [number, number][] {
  const spans: [number, number][] = [];
  let previous: number | undefined;
  let backtrack = false;
  for (const { id } of rows) {
    if (typeof id !== "number" || !Number.isSafeInteger(id)) {
      return [];
    }
    if (previous !== undefined) {
      const gap = direction === "ASC" ? id - previous : previous - id;
      backtrack ||= gap <= -MIN_INDEX_BACKTRACK;
      if (gap >= minRows && gap <= maxRows) {
        spans.push([Math.min(id, previous), Math.max(id, previous)]);
      }
    }
    previous = id;
  }
  return rows.length === INDEX_SAMPLE_STEPS + 1 &&
    backtrack &&
    spans.length >= INDEX_SAMPLE_STEPS * 0.75
    ? spans
    : [];
}

function hasScatteredIndexReads(database: DatabaseSync, index: SqliteSnapshotSourceIndex): boolean {
  const table = quoteSqliteIdentifier(index.table);
  const name = quoteSqliteIdentifier(index.name);
  try {
    if (database.prepare("PRAGMA page_size").get()?.page_size !== 4096) {
      return false;
    }
    const terms = database.prepare(`PRAGMA main.index_xinfo(${name})`).all();
    if (
      terms.length !== 3 ||
      terms[2]?.cid !== -1 ||
      index.columns.some(
        (column, i) =>
          terms[i]?.name !== column || terms[i]?.desc !== 0 || terms[i]?.coll !== "BINARY",
      )
    ) {
      return false;
    }
    const fullIndexes = database
      .prepare(`PRAGMA main.index_list(${table})`)
      .all()
      .filter((row) => row.partial === 0);
    const alias = resolveSqliteRowidAlias(
      database.prepare(`PRAGMA main.table_xinfo(${table})`).all(),
    );
    if (!alias || !fullIndexes.some((row) => row.name === index.name)) {
      return false;
    }
    const row = quoteSqliteIdentifier(alias);
    const hint = sqliteIndexHintSql(name);
    const pageKiBPerRow = fullIndexes.length * 4;
    const minRows = Math.ceil((SNAPSHOT_CACHE_KIB * 1.5) / pageKiBPerRow);
    const maxRows = Math.floor(SNAPSHOT_INDEX_CACHE_KIB / pageKiBPerRow);
    const keys = index.columns.map((column) => `${table}.${quoteSqliteIdentifier(column)}`);
    return (["ASC", "DESC"] as const).every((direction) => {
      const order = keys.map((key) => `${key} COLLATE BINARY ${direction}`).join(", ");
      const rows = database
        .prepare(
          `SELECT ${row} AS id FROM main.${table} ${hint} ORDER BY ${order} LIMIT ${INDEX_SAMPLE_STEPS + 1}`,
        )
        .all();
      const spans = sampleInterleavedSpans(rows, direction, minRows, maxRows);
      if (spans.length === 0) {
        return false;
      }
      const live = database.prepare(
        `SELECT 1 FROM main.${table} NOT INDEXED WHERE ${row} >= ? AND ${row} < ? LIMIT 1 OFFSET ?`,
      );
      return [spans[0], spans[Math.floor(spans.length / 2)], spans.at(-1)].every(
        (span) => span && live.get(...span, minRows - 1),
      );
    });
  } catch {
    return false;
  }
}

export function configureSqliteTemporarySnapshotReadCache(database: DatabaseSync): void {
  // sqlite-allow-raw -- Release build pages and bound the private page cache for subsequent reads.
  database.exec("PRAGMA cache_size = -256; PRAGMA shrink_memory");
}

export function configureSqliteSnapshotReadCache(
  database: DatabaseSync,
  sample?:
    | { sourceBytes: number; index: SqliteSnapshotSourceIndex }
    | { sourceBytes: number; sourceDiskReadBytes: number; publishedBytes: number },
): void {
  const reserveIndexPages =
    sample &&
    sample.sourceBytes > SNAPSHOT_MMAP_BYTES &&
    ("index" in sample
      ? hasSnapshotCacheHeadroom(sample.sourceBytes) &&
        hasScatteredIndexReads(database, sample.index)
      : sample.publishedBytes > SNAPSHOT_MMAP_BYTES &&
        sample.sourceDiskReadBytes >= 2 * sample.sourceBytes &&
        hasSnapshotCacheHeadroom());
  const cacheKiB = reserveIndexPages ? SNAPSHOT_INDEX_CACHE_KIB : SNAPSHOT_CACHE_KIB;
  const mmapBytes = reserveIndexPages ? 192 * 1024 ** 2 : SNAPSHOT_MMAP_BYTES;
  database.exec(`PRAGMA cache_size = -${cacheKiB}; PRAGMA mmap_size = ${mmapBytes};`);
}

export type SqliteReplacementReceipt = SqliteFileContent & {
  targetPath: string;
  identity: FileIdentityStat;
};

export class SqliteReplacementOutcomeUnknownError extends Error {
  constructor(
    readonly receipt: SqliteReplacementReceipt,
    cause: unknown,
  ) {
    super(
      `SQLite replacement outcome is uncertain: ${receipt.targetPath}. Reconcile the target against the retained recovery manifest before retrying.`,
      { cause },
    );
    this.name = "SqliteReplacementOutcomeUnknownError";
  }
}

async function syncFile(filePath: string): Promise<void> {
  await using handle = await fs.open(filePath, "r+");
  await handle.sync();
}

export async function createStoppedSqliteSnapshot(options: {
  sourcePath: string;
  targetPath: string;
  sourceIdentity: BigIntStats;
  integrity?: CreateVerifiedSqliteSnapshotOptions["integrity"];
}): Promise<VerifiedSqliteSnapshot> {
  if (options.sourceIdentity.size === 0n) {
    throw new Error(`SQLite snapshot source must not be empty: ${options.sourcePath}`);
  }
  const publication = await copySqliteFile(
    options.sourcePath,
    options.targetPath,
    options.sourceIdentity,
  );
  const snapshot = openNodeSqliteDatabase(options.targetPath);
  let userVersion: number;
  try {
    configureSqliteSnapshotPragmas(snapshot);
    if (options.integrity) {
      assertSqliteIntegrity(snapshot, options.targetPath, options.integrity);
    }
    userVersion = readSqliteUserVersion(snapshot);
  } finally {
    snapshot.close();
  }
  const identity = await fs.lstat(options.targetPath, { bigint: true });
  if (!sameFileIdentity(publication, identity) || identity.size !== options.sourceIdentity.size) {
    throw new Error(`SQLite snapshot file changed: ${options.targetPath}`);
  }
  await syncFile(options.targetPath);
  const content = await hashPublishedFile(options.targetPath, identity);
  return { path: options.targetPath, userVersion, ...content };
}

export async function publishVerifiedSqliteFile(
  options: PublishVerifiedSqliteFileOptions,
): Promise<void | SqliteReplacementReceipt> {
  return publishSqliteFile(options, false);
}

export async function prepareVerifiedSqliteFile(options: PublishVerifiedSqliteFileOptions) {
  const directory = await createPrivateSqliteTempDirectory(
    path.dirname(options.targetPath),
    ".sqlite-publish-prepared-",
  );
  const directoryIdentity = await fs.lstat(directory, { bigint: true });
  const sourcePath = path.join(directory, "database.sqlite");
  const cleanup = () => removePublicationStagingDirectory(directory, directoryIdentity);
  try {
    let sourceIdentity: BigIntStats | undefined;
    await publishVerifiedSqliteFile({
      ...options,
      targetPath: sourcePath,
      replaceExisting: undefined,
      afterPublish: (guard) => {
        assertSynchronousCallbackResult(
          options.afterPublish?.(guard),
          "SQLite after-publication guard",
        );
        sourceIdentity = fsSync.lstatSync(sourcePath, { bigint: true });
        guard.assertTargetUnchanged();
      },
    });
    if (!sourceIdentity) {
      throw new Error(`SQLite prepared image was not published: ${sourcePath}`);
    }
    const preparedIdentity = sourceIdentity;
    return {
      path: sourcePath,
      cleanup,
      publish: () =>
        publishSqliteFile({ ...options, sourcePath, sourceIdentity: preparedIdentity }, "prepared"),
    };
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw createSqliteLifecycleAggregateError(
        [error, cleanupError],
        "SQLite output preparation and cleanup both failed",
        error,
      );
    }
    throw error;
  }
}

async function publishSqliteFile(
  options: PublishVerifiedSqliteFileOptions,
  consumeOwnedSource: boolean | "prepared",
  deferral?: { deferredIdentity?: BigIntStats },
): Promise<void | SqliteReplacementReceipt> {
  const replacement = options.replaceExisting;
  if (replacement) {
    if (process.platform === "win32") {
      throw new Error("Atomic SQLite replacement is unsupported on this platform");
    }
    assertExpectedContent(
      hashPublishedFileSync(options.targetPath, replacement.expectedIdentity),
      replacement.expectedContent,
      options.targetPath,
    );
  } else {
    await assertTargetAbsent(options.targetPath);
  }
  const targetDirectory = path.resolve(path.dirname(options.targetPath));
  const targetDirectoryPin = await pinDirectory(targetDirectory, {
    label: "SQLite publication directory",
  });
  const targetDirectoryReceipt = targetDirectoryPin.receipt;
  let stagingDir: string;
  try {
    stagingDir =
      consumeOwnedSource === "prepared"
        ? path.dirname(options.sourcePath)
        : await createPrivateSqliteTempDirectory(targetDirectory, ".sqlite-publish-");
  } catch (error) {
    await targetDirectoryPin.close().catch(() => undefined);
    throw error;
  }
  const stagedPath = path.join(stagingDir, "database.sqlite");
  let stagingIdentity: BigIntStats | undefined;
  let source: FileHandle | undefined;
  let target: FileHandle | undefined;
  let targetPinFileDescriptor: number | undefined;
  let publishedIdentity: FileIdentityStat | undefined;
  let publishedStat: Stats | BigIntStats | undefined;
  let replacementAttempt: SqliteReplacementReceipt | undefined;
  let publishedByHardlink = false;
  try {
    stagingIdentity = await fs.lstat(stagingDir, { bigint: true });
    await fs.chmod(stagingDir, 0o700);
    source = await fs.open(options.sourcePath, "r");
    await assertOpenFileIdentity(source, options.sourcePath, options.sourceIdentity);
    const sourceIdentity = await source.stat({ bigint: true });
    let staged: FileIdentityStat & { size: bigint };
    let transferredOwnedImage = false;
    if (consumeOwnedSource === "prepared") {
      if (options.sourcePath !== stagedPath || sourceIdentity.dev !== stagingIdentity.dev) {
        throw new Error(
          `SQLite prepared image is not on its publication volume: ${options.sourcePath}`,
        );
      }
      staged = sourceIdentity;
    } else if (
      consumeOwnedSource &&
      sourceIdentity.dev !== 0n &&
      sourceIdentity.ino !== 0n &&
      sourceIdentity.dev === stagingIdentity.dev
    ) {
      const moved = await publishFileExclusive({
        sourcePath: options.sourcePath,
        targetPath: stagedPath,
        expectedSourceIdentity: sourceIdentity,
        strategy: "link-or-copy",
      });
      requireDirectorySync(moved.directorySync, "SQLite staging transfer directory");
      const opened = fsSync.fstatSync(source.fd, { bigint: true });
      const current = fsSync.lstatSync(options.sourcePath, { bigint: true });
      if (
        !current.isFile() ||
        opened.dev === 0n ||
        opened.ino === 0n ||
        current.dev !== opened.dev ||
        current.ino !== opened.ino
      ) {
        throw new Error(`SQLite snapshot source changed during transfer: ${options.sourcePath}`);
      }
      fsSync.unlinkSync(options.sourcePath);
      const identity = await fs.lstat(stagedPath, { bigint: true });
      if (
        !sameFileIdentity(moved.exactIdentity, identity) ||
        moved.identity.size !== Number(identity.size)
      ) {
        throw new Error(`SQLite snapshot staging file changed during transfer: ${stagedPath}`);
      }
      staged = { ...moved.exactIdentity, size: identity.size };
      transferredOwnedImage = moved.method === "hardlink";
    } else {
      staged = await copyFileExclusive(
        source,
        options.sourcePath,
        stagedPath,
        options.expectedContent,
        options.beforeByteCopy,
      );
    }
    const expectedContent = options.expectedContent;
    await source.close();
    source = undefined;

    await options.validatePublished?.(stagedPath);
    if (!transferredOwnedImage) {
      const validatedContent = await hashPublishedFile(stagedPath, staged);
      assertExpectedContent(validatedContent, expectedContent, options.targetPath);
    }
    await options.beforePublish?.();
    if (!replacement) {
      await assertTargetAbsent(options.targetPath);
    }
    const stagedStatOptions = { bigint: true } as const;
    const currentStagedIdentity = await fs.lstat(stagedPath, stagedStatOptions);
    if (!sameFileStatFingerprint(staged, currentStagedIdentity)) {
      throw new Error(`SQLite snapshot staging file changed during publication: ${stagedPath}`);
    }
    if (replacement) {
      const directoryIdentity = await fs.lstat(targetDirectory, { bigint: true });
      if (directoryIdentity.dev !== currentStagedIdentity.dev) {
        throw new Error("Atomic SQLite replacement requires a same-volume prepared image");
      }
      const durability = await syncDirectory(targetDirectoryReceipt);
      if (durability.status !== "synced") {
        throw new Error("Atomic SQLite replacement requires directory synchronization");
      }
      assertExpectedContent(
        hashPublishedFileSync(options.targetPath, replacement.expectedIdentity),
        replacement.expectedContent,
        options.targetPath,
      );
      assertExpectedContent(
        hashPublishedFileSync(stagedPath, currentStagedIdentity),
        expectedContent,
        stagedPath,
      );
      assertSynchronousCallbackResult(replacement.assertCustody(), "SQLite replacement custody");
      replacementAttempt = {
        targetPath: options.targetPath,
        identity: currentStagedIdentity,
        ...expectedContent,
      };
      fsSync.renameSync(stagedPath, options.targetPath);
      publishedIdentity = currentStagedIdentity;
      publishedStat = currentStagedIdentity;
    } else {
      try {
        const publication = await publishFileExclusive({
          sourcePath: stagedPath,
          targetPath: options.targetPath,
          expectedSourceIdentity: currentStagedIdentity,
          strategy:
            options.requireAtomicPublication || consumeOwnedSource === "prepared"
              ? "link-required"
              : "link-or-copy",
        });
        publishedByHardlink = publication.method === "hardlink";
        publishedIdentity = publication.exactIdentity;
        publishedStat = publication.identity;
        requireDirectorySync(publication.directorySync, "File publication directory");
      } catch (error) {
        const details = getPublishFileExclusiveFailureDetails(error);
        const stagedAfterFailure = details?.targetCreated
          ? await fs.lstat(stagedPath, stagedStatOptions).catch(() => undefined)
          : undefined;
        const stagedPathChanged =
          !stagedAfterFailure || !sameFileStatFingerprint(staged, stagedAfterFailure);
        if (options.requireAtomicPublication && isHardlinkFallbackError(error)) {
          throw new Error(
            `Atomic SQLite publication requires hard-link support in ${targetDirectory}.`,
            { cause: error },
          );
        }
        if (details?.targetCreated) {
          const changed = stagedPathChanged ? "staging file" : "target";
          throw new Error(
            `SQLite snapshot ${changed} changed during publication: ${options.targetPath}`,
            { cause: error },
          );
        }
        throw error;
      }
    }
    const initialPublishedIdentity = publishedIdentity;
    target = await fs.open(options.targetPath, "r");
    await assertOpenFileIdentity(target, options.targetPath, initialPublishedIdentity);
    if (!replacement) {
      await fs.unlink(stagedPath);
    }
    const expectedIdentity = await target.stat({ bigint: true });
    publishedIdentity = expectedIdentity;
    publishedStat = expectedIdentity;
    const hardlinkOnly = transferredOwnedImage && publishedByHardlink && !replacement;
    const deferContentCheck = deferral !== undefined && hardlinkOnly && !options.afterPublish;
    let publishedContent = expectedContent;
    if (!deferContentCheck) {
      publishedContent = await hashOpenPublishedFile(target, options.targetPath, expectedIdentity);
      assertExpectedContent(publishedContent, expectedContent, options.targetPath);
    }
    await target.close();
    target = undefined;
    await removePublicationStagingDirectory(stagingDir, stagingIdentity);
    requireDirectorySync(
      await syncDirectory(targetDirectoryReceipt),
      "SQLite publication directory",
    );
    targetPinFileDescriptor = fsSync.openSync(options.targetPath, "r");
    assertOpenFileIdentitySync(targetPinFileDescriptor, options.targetPath, expectedIdentity);

    const guard: PublishedSqliteFileGuard = {
      assertTargetMatchesExpectedContent: (finalCheck) => {
        const content = hashPublishedFileSync(options.targetPath, expectedIdentity);
        assertExpectedContent(content, expectedContent, options.targetPath);
        assertSynchronousCallbackResult(finalCheck?.(), "SQLite publication final check");
        assertPublishedFileIdentitySync(options.targetPath, expectedIdentity, expectedContent);
      },
      assertTargetUnchanged: (finalCheck) => {
        assertPublishedFileIdentitySync(options.targetPath, expectedIdentity, expectedContent);
        assertSynchronousCallbackResult(finalCheck?.(), "SQLite publication final check");
        assertPublishedFileIdentitySync(options.targetPath, expectedIdentity, expectedContent);
        return { stat: expectedIdentity, content: publishedContent };
      },
    };
    if (options.afterPublish) {
      assertSynchronousCallbackResult(
        options.afterPublish(guard),
        "SQLite after-publication guard",
      );
    } else {
      guard.assertTargetUnchanged();
    }
    fsSync.closeSync(targetPinFileDescriptor);
    targetPinFileDescriptor = undefined;
    if (deferral && deferContentCheck) {
      deferral.deferredIdentity = expectedIdentity;
    }
    if (replacementAttempt) {
      return { ...replacementAttempt, identity: expectedIdentity };
    }
  } catch (error) {
    if (replacementAttempt) {
      throw new SqliteReplacementOutcomeUnknownError(replacementAttempt, error);
    }
    if (target && publishedIdentity) {
      const openedIdentity = await target.stat({ bigint: true }).catch(() => undefined);
      if (openedIdentity && sameFileIdentity(openedIdentity, publishedIdentity)) {
        publishedIdentity = openedIdentity;
        publishedStat = openedIdentity;
      }
    }
    if (publishedIdentity && publishedStat && consumeOwnedSource !== "prepared") {
      const removed = removePublishedTargetIfOwned(
        options.targetPath,
        publishedIdentity,
        publishedStat,
      );
      if (removed) {
        await syncDirectory(targetDirectoryReceipt).catch(() => undefined);
      }
    }
    if (consumeOwnedSource !== "prepared") {
      if (stagingIdentity) {
        await removePublicationStagingDirectory(stagingDir, stagingIdentity).catch(() => undefined);
      } else {
        await fs.rmdir(stagingDir).catch(() => undefined);
      }
    }
    throw error;
  } finally {
    if (targetPinFileDescriptor !== undefined) {
      fsSync.closeSync(targetPinFileDescriptor);
    }
    if (target) {
      await target.close().catch(() => undefined);
    }
    if (source) {
      await source.close().catch(() => undefined);
    }
    await targetDirectoryPin.close().catch(() => undefined);
  }
}

export async function createVerifiedSqliteSnapshot(
  options: CreateVerifiedSqliteSnapshotOptions,
): Promise<VerifiedSqliteSnapshot> {
  const retained = options.sourceAcquisition?.preparedSource;
  const cleanupOptions = { cleanupFailure: options.sourceAcquisition?.cleanupFailure };
  const create = async () => {
    const sourcePath = options.sourceAcquisition
      ? await fs.realpath(options.sourcePath)
      : options.sourcePath;
    await assertRegularSourceFile(sourcePath, options.requireNonEmptySource === true);
    await assertTargetAbsent(options.targetPath);
    const acquireSource = async <T>(prepare: () => Promise<T>): Promise<T> => {
      const sourceBytes = options.onStage ? (await fs.stat(sourcePath)).size : 0;
      options.onStage?.("source-acquisition", "start", sourceBytes);
      return await prepare();
    };
    const reportAcquired = async (privateSourcePath: string) => {
      if (options.onStage) {
        options.onStage("source-acquisition", "done", (await fs.stat(privateSourcePath)).size);
      }
    };

    if (retained) {
      if (options.captureSource) {
        throw new Error("Trajectory capture requires a fresh SQLite source snapshot");
      }
      const current = captureSqlitePrivateSnapshotFamily(
        retained.prepared.location,
        retained.family.root,
      );
      if (
        sourcePath !== retained.sourcePath ||
        current?.main !== retained.family.main ||
        current?.wal !== retained.family.wal
      ) {
        throw new Error("SQLite snapshot prepared source changed before transfer");
      }
      return verifyAndPublishSqliteSnapshot(options, retained.prepared.location);
    }

    if (options.preserveRowIds && !options.sourceAcquisition) {
      const recordSourceIntegrity = captureSqliteMaintenanceIntegrity(
        sourcePath,
        options.integrity,
      );
      // Physical copies choose their SQLite cut internally, so require the staged
      // file generation to stay unchanged through source acquisition.
      await options.captureSource?.stage();
      const prepared = await acquireSource(() =>
        prepareSqliteReadOnlyLocation(sourcePath, {
          preserveSourceArtifacts: true,
          ...(options.captureSource ? { shared: false as const } : {}),
        }),
      );
      return withPreparedSqliteSnapshot(prepared, async (privateSourcePath) => {
        await options.captureSource?.validate();
        await reportAcquired(privateSourcePath);
        return verifyAndPublishSqliteSnapshot(options, privateSourcePath, recordSourceIntegrity);
      });
    }
    if (options.sourceAcquisition) {
      const acquisition = options.sourceAcquisition;
      await options.captureSource?.stage();
      const prepared = await acquireSource(() =>
        acquisition.preserveSourceArtifacts
          ? prepareSqliteReadOnlyCopyInProcess(sourcePath, acquisition.stagingRoot)
          : prepareSqliteReadOnlyLocationInProcess(
              sourcePath,
              acquisition.stagingRoot,
              undefined,
              options.onProgress,
            ),
      );
      return withPreparedSqliteSnapshot(
        prepared,
        async (privateSourcePath) => {
          await options.captureSource?.validate();
          await reportAcquired(privateSourcePath);
          return verifyAndPublishSqliteSnapshot(options, privateSourcePath);
        },
        cleanupOptions,
      );
    }
    await options.captureSource?.stage();
    const prepared = await acquireSource(() =>
      withSqliteSnapshotSource(
        sourcePath,
        async (snapshotSourcePath) => {
          const sourceBytes = options.onStage ? (await fs.stat(snapshotSourcePath)).size : 0;
          options.onStage?.("online-copy", "start", sourceBytes);
          const privateSource = snapshotSourcePath !== sourcePath;
          // A hot rollback journal is recovered into a private source first.
          // Check the log generation before the later copy of that frozen source.
          if (privateSource) {
            await options.captureSource?.validate();
          }
          return createOnlineReadOnlyBackup(
            snapshotSourcePath,
            path.dirname(options.targetPath),
            undefined,
            options.onProgress,
            privateSource ? undefined : options.captureSource?.captureSource,
          );
        },
        undefined,
        options.captureSource?.stage,
      ),
    ).catch((error: unknown) => {
      throw new Error(
        `SQLite database cannot be snapshotted safely: ${options.sourcePath}. ${formatErrorMessage(error)}`,
        { cause: error },
      );
    });
    return withPreparedSqliteSnapshot(prepared, async (privateSourcePath) => {
      if (options.onStage) {
        options.onStage("online-copy", "done", (await fs.stat(privateSourcePath)).size);
      }
      await reportAcquired(privateSourcePath);
      return verifyAndPublishSqliteSnapshot(options, privateSourcePath);
    });
  };
  return retained
    ? withPreparedSqliteSnapshot(retained.prepared, create, cleanupOptions)
    : create();
}

async function verifyAndPublishSqliteSnapshot(
  options: CreateVerifiedSqliteSnapshotOptions,
  privateSourcePath: string,
  recordSourceIntegrity?: () => void,
): Promise<VerifiedSqliteSnapshot> {
  const stagingDir = path.dirname(privateSourcePath);
  await fs.chmod(stagingDir, 0o700);
  const stagedPath = privateSourcePath;
  let outputPath = stagedPath;
  let sourceBytes = 0;
  const measureReads =
    process.platform === "linux" &&
    !process.versions.bun &&
    !options.preserveRowIds &&
    options.integrity?.check !== "quick";
  let sourceDiskReadBytes = 0;
  let stagedIdentity: BigIntStats | undefined;
  try {
    await withSqliteSnapshotSource(
      privateSourcePath,
      async (snapshotSourcePath) => {
        if (options.onStage || measureReads) {
          sourceBytes = (await fs.stat(snapshotSourcePath)).size;
        }
        const source = openNodeSqliteDatabase(snapshotSourcePath, {
          readOnly: true,
        });
        try {
          source.exec("PRAGMA busy_timeout = 30000; PRAGMA trusted_schema = OFF; BEGIN;");
          try {
            const autoVacuum =
              options.preserveRowIds === true && !options.transform && !options.validate
                ? source.prepare("PRAGMA auto_vacuum;").get()?.auto_vacuum
                : undefined;
            if (autoVacuum !== 0 && autoVacuum !== 2) {
              options.onStage?.("source-integrity", "start", sourceBytes);
              const measureSource = measureReads && sourceBytes > SNAPSHOT_MMAP_BYTES;
              const index =
                measureSource &&
                options.sourceIndex &&
                !options.sourceAcquisition &&
                snapshotSourcePath === stagedPath &&
                readThreadDiskReadBytes() !== undefined
                  ? options.sourceIndex
                  : undefined;
              configureSqliteSnapshotReadCache(source, index && { sourceBytes, index });
              const before = measureSource ? readThreadDiskReadBytes() : undefined;
              const { staleFts } = assertSqliteIntegrity(
                source,
                options.sourcePath,
                options.integrity,
              );
              if (before !== undefined) {
                sourceDiskReadBytes = (readThreadDiskReadBytes() ?? before) - before;
              }
              options.onStage?.("source-integrity", "done", sourceBytes);
              if (!staleFts) {
                recordSourceIntegrity?.();
              }
            }
            options.validate?.(source, options.sourcePath);
          } finally {
            source.exec("ROLLBACK;");
          }
        } finally {
          if (source.isOpen) {
            source.close();
          }
        }
      },
      options.onStage
        ? (phase, bytes) => options.onStage?.("source-acquisition", phase, bytes)
        : undefined,
    );

    await fs.chmod(stagedPath, 0o600);
    const snapshot = openNodeSqliteDatabase(stagedPath);
    try {
      configureSqliteSnapshotPragmas(snapshot);
      if (options.transform) {
        await options.transform(snapshot);
      }
      if (!options.preserveRowIds) {
        options.onStage?.("vacuum", "start", sourceBytes);
        const compactedPath = path.join(stagingDir, "database.sqlite.partial");
        snapshot.prepare("VACUUM INTO ?;").run(resolveSqliteFilesystemPath(compactedPath));
        outputPath = compactedPath;
        await fs.chmod(outputPath, 0o600);
        options.onStage?.("vacuum", "done", (await fs.stat(outputPath)).size);
      }
      const userVersion = readSqliteUserVersion(snapshot);
      snapshot.close();
      retireSqliteDatabaseAdmissionForPath(stagedPath);
      await syncFile(outputPath);
      stagedIdentity = await fs.lstat(outputPath, { bigint: true });
      const publishedBytes = Number(stagedIdentity.size);
      options.onStage?.("hash", "start", publishedBytes);
      const expectedContent = await hashPublishedFile(outputPath, stagedIdentity);
      options.onStage?.("hash", "done", publishedBytes);
      const deferral: { deferredIdentity?: BigIntStats } | undefined =
        options.deferPublishedContentCheck ? {} : undefined;
      await publishSqliteFile(
        {
          sourceIdentity: stagedIdentity,
          sourcePath: outputPath,
          targetPath: options.targetPath,
          expectedContent,
          beforePublish: options.beforePublish,
          afterPublish: options.afterPublish,
          validatePublished: (publishedPath) => {
            const published = openNodeSqliteDatabase(publishedPath, {
              readOnly: true,
            });
            try {
              configureSqliteSnapshotReadCache(published, {
                sourceBytes,
                sourceDiskReadBytes,
                publishedBytes,
              });
              published.exec("PRAGMA busy_timeout = 30000; PRAGMA trusted_schema = OFF;");
              options.onStage?.("published-integrity", "start", publishedBytes);
              assertSqliteIntegrity(published, options.targetPath, options.integrity);
              options.onStage?.("published-integrity", "done", publishedBytes);
              options.validate?.(published, options.targetPath);
            } finally {
              published.close();
              retireSqliteDatabaseAdmissionForPath(publishedPath);
            }
          },
        },
        true,
        deferral,
      );
      const receipt = { path: options.targetPath, userVersion, ...expectedContent };
      const identity = deferral?.deferredIdentity;
      return identity ? { ...receipt, deferredContentCheck: { identity } } : receipt;
    } finally {
      if (snapshot.isOpen) {
        snapshot.close();
      }
    }
  } catch (error) {
    throw new Error(
      `SQLite database cannot be snapshotted safely: ${options.sourcePath}. ${formatErrorMessage(error)}`,
      { cause: error },
    );
  }
}
