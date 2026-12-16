import { randomUUID } from "node:crypto";
import fsSync, { type BigIntStats, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  assertDirectoryIdentitySync as assertExactDirectoryIdentitySync,
  sameFileIdentity,
  type FileIdentityStat,
} from "@openclaw/fs-safe/advanced";
import { loadSqliteVecExtension } from "../infra/database-engine/sqlite-vec.js";
import {
  ensureDurableDirectory,
  getPublishFileExclusiveFailureDetails,
  pinDirectory,
  publishFileNoClobber,
  requireDirectorySync,
  syncDirectory,
  syncDirectoryIfSupported,
  type DirectoryReceipt,
  type ExactDirectoryReceipt,
  type PinnedDirectory,
} from "../infra/directory-durability.js";
import {
  canonicalPathFromExistingAncestor,
  ensureAbsoluteDirectory,
  isPathInside,
} from "../infra/fs-safe.js";
import { findGitRoot } from "../infra/git-root.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { applyPrivateModeSync } from "../infra/private-mode.js";
import { SQLITE_SIDECAR_SUFFIXES } from "../infra/sqlite-files.js";
import { assertSqliteIntegrity } from "../infra/sqlite-integrity.js";
import {
  createPrivateSqliteDirectory,
  createPrivateSqliteTempDirectory,
} from "../infra/sqlite-private-directory.js";
import { publishVerifiedSqliteFile } from "../infra/sqlite-snapshot.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { shellEscape } from "../shared/shell-quote.js";
import {
  capturePostgresBackup,
  readBackupEngine,
  runOfflineDatabaseBackup,
  preparePostgresRestore,
  verifyMatchedPostgresBackup,
} from "./database-backup.js";
import { readSnapshotExportEnvelope } from "./export-envelope.js";
import {
  assertDirectory,
  assertDirectoryIdentity,
  assertDirectoryIdentitySync,
  assertPrivateStagingDirectory,
  assertTrustedStagingRoot,
} from "./local-repository-directory-policy.js";
import {
  createPrivateSnapshotDirectory,
  isPrivateDirectoryAlreadyExists,
} from "./local-repository-private-directory.js";
import {
  copySnapshotArtifact,
  hashSnapshotArtifact,
  readSnapshotManifest,
  type SnapshotArtifactDigest,
  writeSnapshotManifest,
} from "./manifest.js";
import {
  buildSnapshotValidator,
  createOpenClawSnapshotCopy,
  normalizeSnapshotIdentity,
} from "./openclaw-snapshot-copy.js";
import { assertFreshRestoreTarget, assertNoSqliteSidecarsSync } from "./restore-paths.js";
import {
  SNAPSHOT_MANIFEST_FILENAME,
  SNAPSHOT_SQLITE_FILENAME,
  type SnapshotDatabaseIdentity,
  type SnapshotDatabaseManifest,
  type SnapshotDatabaseRef,
  type SnapshotManifest,
  type SnapshotRef,
  type SnapshotResult,
  type SnapshotSummary,
  type SnapshotVerificationResult,
  type EngineSnapshotResult,
} from "./snapshot-provider.js";

const SNAPSHOT_DIRECTORY_MODE = 0o700;
const SNAPSHOT_FILE_MODE = 0o600;
const SNAPSHOT_PENDING_FILENAME = ".pending";
const SNAPSHOT_ARTIFACT_ENTRIES = new Set([
  SNAPSHOT_MANIFEST_FILENAME,
  SNAPSHOT_PENDING_FILENAME,
  SNAPSHOT_SQLITE_FILENAME,
]);
const RESTORE_STAGING_ENTRIES = new Set([SNAPSHOT_SQLITE_FILENAME]);
const VALIDATION_STAGING_ENTRIES = new Set([
  SNAPSHOT_SQLITE_FILENAME,
  ...SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${SNAPSHOT_SQLITE_FILENAME}${suffix}`),
]);
type LocalSqliteSnapshotProviderOptions = {
  readonly allowedDatabaseRoles?: readonly SnapshotDatabaseIdentity["role"][];
  readonly repositoryPath: string;
  readonly validationRootPath?: string;
  readonly now?: () => Date;
};

export function createLocalSqliteSnapshotProvider(options: LocalSqliteSnapshotProviderOptions) {
  return new LocalSqliteSnapshotProvider(options);
}

export function createLocalSnapshotProvider({
  expectedPostgresSource: expectedSource,
  ...options
}: LocalSqliteSnapshotProviderOptions & {
  expectedPostgresSource?: { storeId: string; namespace: string };
}) {
  const native = createLocalSqliteSnapshotProvider(options);
  const repository = path.resolve(options.repositoryPath);
  const locate = async (snapshot: SnapshotRef) => {
    const directory = path.resolve(snapshot.path);
    if (path.dirname(directory) !== repository) {
      throw new Error("Snapshot must be an immediate repository child.");
    }
    await assertTrustedStagingRoot(await fs.lstat(repository, { bigint: true }), repository);
    assertDirectory(await fs.lstat(directory, { bigint: true }), directory, "Snapshot");
    return directory;
  };
  const provider = {
    async create(database: SnapshotDatabaseRef): Promise<EngineSnapshotResult> {
      if (readBackupEngine(database.path).engine === "sqlite") {
        return native.create(database);
      }
      const trusted = await ensurePrivateSnapshotRepositoryRoot(repository);
      const directory = path.join(
        trusted,
        `${(options.now?.() ?? new Date()).toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID()}`,
      );
      const identity = normalizeSnapshotIdentity(database.identity);
      if (options.allowedDatabaseRoles && !options.allowedDatabaseRoles.includes(identity.role)) {
        throw new Error("Snapshot database role is not allowed.");
      }
      const manifest = await capturePostgresBackup({ sourcePath: database.path, directory });
      return { ref: { path: directory }, manifest };
    },
    async verify(snapshot: SnapshotRef) {
      const directory = await locate(snapshot);
      const envelope = await readSnapshotExportEnvelope(directory);
      if (envelope.engine === "sqlite" && !expectedSource) {
        return native.verify(snapshot);
      }
      const manifest = await verifyMatchedPostgresBackup(directory, "user-backup", expectedSource);
      return { ok: true as const, manifest };
    },
    async restoreFresh(snapshot: SnapshotRef, targetPath: string) {
      const directory = await locate(snapshot);
      const envelope = await readSnapshotExportEnvelope(directory);
      if (envelope.engine === "sqlite" && !expectedSource) {
        return native.restoreFresh(snapshot, targetPath);
      }
      const target = path.join(
        await canonicalPathFromExistingAncestor(path.dirname(path.resolve(targetPath))),
        path.basename(targetPath),
      );
      if (isPathInside(repository, target)) {
        throw new Error("Restore target must be outside its repository.");
      }
      await assertFreshRestoreTarget(target);
      const receipt = await ensureRestoreParentDirectory(path.dirname(target));
      return runOfflineDatabaseBackup(target, ({ config, assertCurrent }) =>
        withPrivateSqliteStagingDirectory({
          rootReceipt: receipt,
          prefix: ".tmp-restore-",
          allowedEntries: RESTORE_STAGING_ENTRIES,
          operation: async (staging) => {
            const sourcePath = path.join(staging, SNAPSHOT_SQLITE_FILENAME);
            const content = await preparePostgresRestore({
              directory,
              anchorPath: sourcePath,
              config,
              profile: "user-backup",
              expectedSource,
              assertCurrent,
            });
            await publishVerifiedSqliteFile({
              sourcePath,
              sourceIdentity: await fs.lstat(sourcePath, { bigint: true }),
              targetPath: target,
              expectedContent: content,
              requireAtomicPublication: true,
              beforePublish: async () => {
                assertCurrent();
                await assertFreshRestoreTarget(target);
              },
              afterPublish: (guard) => guard.assertTargetMatchesExpectedContent(assertCurrent),
            });
            return { ok: true as const, manifest: envelope.manifest };
          },
        }),
      );
    },
    async list(): Promise<EngineSnapshotResult[]> {
      const summaries: EngineSnapshotResult[] = [];
      if (!(await lstatIfExists(repository))) {
        return [];
      }
      for (const entry of await fs.readdir(repository, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".tmp-")) {
          continue;
        }
        const ref = { path: path.join(repository, entry.name) };
        if (await lstatIfExists(path.join(ref.path, ".pending"))) {
          continue;
        }
        summaries.push({ ref, manifest: (await provider.verify(ref)).manifest });
      }
      return summaries.toSorted((a, b) => b.manifest.createdAt.localeCompare(a.manifest.createdAt));
    },
  };
  return provider;
}

class LocalSqliteSnapshotProvider {
  readonly #allowedDatabaseRoles: readonly SnapshotDatabaseIdentity["role"][] | undefined;
  readonly #repositoryPath: string;
  readonly #validationRootPath: string;
  readonly #now: () => Date;

  constructor(options: LocalSqliteSnapshotProviderOptions) {
    this.#allowedDatabaseRoles = options.allowedDatabaseRoles;
    this.#repositoryPath = path.resolve(options.repositoryPath);
    this.#validationRootPath = path.resolve(
      options.validationRootPath ?? path.dirname(this.#repositoryPath),
    );
    this.#now = options.now ?? (() => new Date());
  }

  async create(database: SnapshotDatabaseRef): Promise<SnapshotResult> {
    const repositoryReceipt = await ensurePrivateDirectory(
      this.#repositoryPath,
      "SQLite snapshot repository",
    );
    const repositoryIdentity = repositoryReceipt.exactIdentity;
    const trustedRepositoryPath = await assertTrustedStagingRoot(
      repositoryIdentity,
      this.#repositoryPath,
    );
    const sourcePath = path.resolve(database.path);
    const identity = normalizeSnapshotIdentity(database.identity);
    const now = this.#now();
    if (!Number.isFinite(now.getTime())) {
      throw new Error("SQLite snapshot timestamp is invalid.");
    }
    const timestamp = now.toISOString().replaceAll(/[:.]/g, "-");
    const snapshotId = `${timestamp}-${randomUUID()}`;
    const snapshotRefPath = path.join(this.#repositoryPath, snapshotId);
    const snapshotDir = path.join(trustedRepositoryPath, snapshotId);
    const stagingDir = path.join(trustedRepositoryPath, `.tmp-${randomUUID()}`);
    const artifactPath = path.join(stagingDir, SNAPSHOT_SQLITE_FILENAME);
    await assertDirectoryIdentity(trustedRepositoryPath, repositoryIdentity);
    await createPrivateSqliteDirectory(stagingDir);

    let stagingIdentity: BigIntStats | undefined;
    let publishedDirectory: PinnedDirectory | undefined;
    let publishedIdentity: FileIdentityStat | undefined;
    const publishedEntries = new Map<string, FileIdentityStat>();
    let snapshotDirectoryCreated = false;
    try {
      await assertDirectoryIdentity(trustedRepositoryPath, repositoryIdentity);
      stagingIdentity = await fs.lstat(stagingDir, { bigint: true });
      applyPrivateModeSync(stagingDir, SNAPSHOT_DIRECTORY_MODE);
      await assertPrivateStagingDirectory(stagingIdentity, stagingDir);
      await assertDirectoryIdentity(trustedRepositoryPath, repositoryIdentity);
      const result = await createOpenClawSnapshotCopy({
        database: { path: sourcePath, identity },
        targetPath: artifactPath,
      });
      applyPrivateModeSync(artifactPath, SNAPSHOT_FILE_MODE);
      const artifact = await hashSnapshotArtifact(stagingDir);
      const manifest: SnapshotManifest = {
        schemaVersion: 1,
        snapshotId,
        createdAt: now.toISOString(),
        database: buildDatabaseManifest(identity, sourcePath, result.userVersion),
        artifact: {
          path: SNAPSHOT_SQLITE_FILENAME,
          sha256: artifact.sha256,
          sizeBytes: artifact.sizeBytes,
        },
      };
      await writeSnapshotManifest(stagingDir, manifest);
      applyPrivateModeSync(path.join(stagingDir, SNAPSHOT_MANIFEST_FILENAME), SNAPSHOT_FILE_MODE);
      await syncDirectoryIfSupported(stagingDir);

      await assertDirectoryIdentity(trustedRepositoryPath, repositoryIdentity);
      await createPrivateSnapshotDirectory(snapshotDir);
      snapshotDirectoryCreated = true;
      await assertDirectoryIdentity(trustedRepositoryPath, repositoryIdentity);
      publishedDirectory = await pinDirectory(snapshotDir, {
        label: "SQLite snapshot directory",
      });
      publishedIdentity = publishedDirectory.receipt.exactIdentity;
      applyPrivateModeSync(snapshotDir, SNAPSHOT_DIRECTORY_MODE);
      await assertPrivateStagingDirectory(publishedIdentity, snapshotDir);
      await publishedDirectory.assertCurrent();
      const pendingPath = path.join(snapshotDir, SNAPSHOT_PENDING_FILENAME);
      const pendingHandle = await fs.open(pendingPath, "wx+", SNAPSHOT_FILE_MODE);
      let pendingIdentity: BigIntStats;
      try {
        pendingIdentity = await pendingHandle.stat({ bigint: true });
        publishedEntries.set(SNAPSHOT_PENDING_FILENAME, pendingIdentity);
        await pendingHandle.sync();
      } finally {
        await pendingHandle.close();
      }
      await publishedDirectory.assertCurrent();
      requireDirectorySync(await publishedDirectory.sync(), "SQLite snapshot directory");
      await assertDirectoryIdentity(trustedRepositoryPath, repositoryIdentity);
      requireDirectorySync(await syncDirectory(repositoryReceipt), "SQLite snapshot repository");
      await publishedDirectory.assertCurrent();
      await publishSnapshotEntryNoOverwrite(
        path.join(stagingDir, SNAPSHOT_SQLITE_FILENAME),
        path.join(snapshotDir, SNAPSHOT_SQLITE_FILENAME),
        SNAPSHOT_SQLITE_FILENAME,
        publishedEntries,
      );
      await publishedDirectory.assertCurrent();
      await publishSnapshotEntryNoOverwrite(
        path.join(stagingDir, SNAPSHOT_MANIFEST_FILENAME),
        path.join(snapshotDir, SNAPSHOT_MANIFEST_FILENAME),
        SNAPSHOT_MANIFEST_FILENAME,
        publishedEntries,
      );
      await publishedDirectory.assertCurrent();
      requireDirectorySync(await publishedDirectory.sync(), "SQLite snapshot directory");
      await commitPendingSnapshot({
        allowedDatabaseRoles: undefined,
        repositoryIdentity,
        repositoryPath: trustedRepositoryPath,
        snapshotPath: snapshotDir,
        snapshotDirectory: publishedDirectory,
        validationRootPath: trustedRepositoryPath,
        expected: { manifest, pendingIdentity },
      });
      publishedEntries.delete(SNAPSHOT_PENDING_FILENAME);
      await publishedDirectory.close();
      publishedDirectory = undefined;
      return { ref: { path: snapshotRefPath }, manifest };
    } catch (error) {
      await publishedDirectory?.close().catch(() => undefined);
      if (snapshotDirectoryCreated) {
        publishedIdentity ??= await fs.lstat(snapshotDir, { bigint: true }).catch(() => undefined);
      }
      if (publishedIdentity) {
        const removed = await removePublishedSnapshotDirectoryIfOwned(
          snapshotDir,
          publishedIdentity,
          publishedEntries,
        );
        if (removed) {
          await syncDirectoryIfSupported(trustedRepositoryPath);
        }
      }
      throw error;
    } finally {
      const removed = stagingIdentity
        ? await removePrivateDirectoryIfOwned(
            stagingDir,
            stagingIdentity,
            SNAPSHOT_ARTIFACT_ENTRIES,
          ).catch(() => false)
        : await fs
            .rmdir(stagingDir)
            .then(() => true)
            .catch(() => false);
      if (removed) {
        await syncDirectoryIfSupported(trustedRepositoryPath).catch(() => undefined);
      }
    }
  }

  async verify(snapshot: SnapshotRef): Promise<SnapshotVerificationResult> {
    const snapshotDir = await this.#resolveSnapshotDirectory(snapshot);
    const manifest = await readVerifiedSnapshotManifest(snapshotDir);
    assertAllowedDatabaseRole(manifest, this.#allowedDatabaseRoles);
    const artifact = await hashSnapshotArtifact(snapshotDir);
    const artifactPath = path.join(snapshotDir, SNAPSHOT_SQLITE_FILENAME);
    assertArtifactMatchesManifest(artifactPath, artifact, manifest);
    await verifySnapshotDatabaseFile(
      artifactPath,
      artifact.identity,
      manifest,
      this.#validationRootPath,
    );
    await assertSnapshotContents(snapshotDir);
    return { ok: true, manifest };
  }

  async restoreFresh(
    snapshot: SnapshotRef,
    targetPath: string,
  ): Promise<SnapshotVerificationResult> {
    const snapshotDir = await this.#resolveSnapshotDirectory(snapshot);
    const manifest = await readVerifiedSnapshotManifest(snapshotDir);
    assertAllowedDatabaseRole(manifest, this.#allowedDatabaseRoles);
    const resolvedTargetPath = path.resolve(targetPath);
    await assertFreshRestoreTarget(resolvedTargetPath);
    const canonicalRepositoryPath = await fs.realpath(this.#repositoryPath);
    const canonicalRestoreParentPath = await canonicalPathFromExistingAncestor(
      path.dirname(resolvedTargetPath),
    );
    const canonicalTargetPath = path.join(
      canonicalRestoreParentPath,
      path.basename(resolvedTargetPath),
    );
    if (isPathInside(canonicalRepositoryPath, canonicalTargetPath)) {
      throw new Error(
        `SQLite restore target must be outside snapshot repository ${this.#repositoryPath}: ${resolvedTargetPath}`,
      );
    }
    const restoreParentPath = path.dirname(canonicalTargetPath);
    const restoreParentReceipt = await ensureRestoreParentDirectory(restoreParentPath);
    const trustedRestoreParentPath = await fs.realpath(restoreParentPath);
    const trustedTargetPath = path.join(
      trustedRestoreParentPath,
      path.basename(resolvedTargetPath),
    );
    const targetPathChanged =
      !isPathInside(canonicalTargetPath, trustedTargetPath) ||
      !isPathInside(trustedTargetPath, canonicalTargetPath);
    if (targetPathChanged) {
      throw new Error(
        `SQLite restore target changed while creating its parent: ${resolvedTargetPath}`,
      );
    }
    if (isPathInside(canonicalRepositoryPath, trustedTargetPath)) {
      throw new Error(
        `SQLite restore target must be outside snapshot repository ${this.#repositoryPath}: ${resolvedTargetPath}`,
      );
    }
    const restoreParentIdentity = await fs.lstat(trustedRestoreParentPath, { bigint: true });
    if (!sameFileIdentity(restoreParentReceipt.exactIdentity, restoreParentIdentity)) {
      throw new Error(
        `SQLite restore parent changed after durable creation: ${trustedRestoreParentPath}`,
      );
    }
    // Existing databases need a crash-recoverable main/WAL/SHM swap protocol.
    // This path is deliberately fresh-only and refuses every preexisting sidecar.
    await assertFreshRestoreTarget(trustedTargetPath);

    return await withPrivateSqliteStagingDirectory({
      rootReceipt: restoreParentReceipt,
      prefix: ".tmp-restore-",
      allowedEntries: RESTORE_STAGING_ENTRIES,
      operation: async (stagingDir, stagingIdentity) => {
        const stagedSourcePath = path.join(stagingDir, SNAPSHOT_SQLITE_FILENAME);
        const stagedArtifact = await copySnapshotArtifact(snapshotDir, stagedSourcePath);
        await assertDirectoryIdentity(stagingDir, stagingIdentity);
        assertArtifactMatchesManifest(stagedSourcePath, stagedArtifact, manifest);
        await assertSnapshotContents(snapshotDir);
        await verifySnapshotDatabaseFile(
          stagedSourcePath,
          stagedArtifact.identity,
          manifest,
          trustedRestoreParentPath,
        );
        await publishVerifiedSqliteFile({
          sourceIdentity: stagedArtifact.identity,
          sourcePath: stagedSourcePath,
          targetPath: trustedTargetPath,
          expectedContent: manifest.artifact,
          requireAtomicPublication: true,
          beforePublish: async () => {
            await assertDirectoryIdentity(trustedRestoreParentPath, restoreParentIdentity);
            await assertFreshRestoreTarget(trustedTargetPath);
          },
          afterPublish: (guard) => {
            guard.assertTargetMatchesExpectedContent(() => {
              assertDirectoryIdentitySync(trustedRestoreParentPath, restoreParentIdentity);
              assertNoSqliteSidecarsSync(
                trustedTargetPath,
                "Restored SQLite database has unexpected sidecar",
              );
            });
          },
        });
        return { ok: true, manifest };
      },
    });
  }

  async list(): Promise<SnapshotSummary[]> {
    const repositoryStat = await lstatIfExists(this.#repositoryPath);
    if (!repositoryStat) {
      return [];
    }
    assertDirectory(repositoryStat, this.#repositoryPath, "SQLite snapshot repository");

    if (findGitRoot(this.#repositoryPath, { maxDepth: 1 })) {
      throw new Error(
        `Git backup repository is not a SQLite snapshot repository: ${this.#repositoryPath}. Use \`openclaw backup git log --repository <path>\` instead.`,
      );
    }

    const entries = await fs.readdir(this.#repositoryPath, { withFileTypes: true });
    const snapshots: SnapshotSummary[] = [];
    for (const entry of entries) {
      const snapshotPath = path.join(this.#repositoryPath, entry.name);
      if (entry.name.startsWith(".tmp-")) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) {
          throw new Error(
            `SQLite snapshot repository contains unsafe staging entry: ${snapshotPath}`,
          );
        }
        continue;
      }
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        throw new Error(`SQLite snapshot repository contains unexpected entry: ${snapshotPath}`);
      }
      const snapshotState = await classifySnapshotDirectory(snapshotPath);
      if (snapshotState === "incomplete") {
        continue;
      }
      const manifest =
        snapshotState === "complete-pending"
          ? await recoverCompletePendingSnapshot({
              allowedDatabaseRoles: this.#allowedDatabaseRoles,
              repositoryIdentity: repositoryStat,
              repositoryPath: this.#repositoryPath,
              snapshotPath,
              validationRootPath: this.#validationRootPath,
            })
          : await readVerifiedSnapshotManifest(snapshotPath);
      assertAllowedDatabaseRole(manifest, this.#allowedDatabaseRoles);
      snapshots.push({
        ref: { path: snapshotPath },
        manifest,
      });
    }
    return snapshots.toSorted(
      (left, right) =>
        right.manifest.createdAt.localeCompare(left.manifest.createdAt) ||
        right.manifest.snapshotId.localeCompare(left.manifest.snapshotId),
    );
  }

  async #resolveSnapshotDirectory(snapshot: SnapshotRef): Promise<string> {
    const snapshotDir = path.resolve(snapshot.path);
    if (path.dirname(snapshotDir) !== this.#repositoryPath) {
      throw new Error(
        `SQLite snapshot must be an immediate child of repository ${this.#repositoryPath}: ${snapshotDir}`,
      );
    }
    const repositoryStat = await lstatIfExists(this.#repositoryPath);
    if (!repositoryStat) {
      throw new Error(
        `SQLite snapshot repository does not exist: ${this.#repositoryPath}. Check the snapshot path or create a snapshot with \`openclaw backup sqlite create\`.`,
      );
    }
    assertDirectory(repositoryStat, this.#repositoryPath, "SQLite snapshot repository");
    const snapshotStat = await lstatIfExists(snapshotDir);
    if (!snapshotStat) {
      throw new Error(
        `SQLite snapshot does not exist: ${snapshotDir}. Run \`openclaw backup sqlite list --repository ${this.#repositoryPath}\` to inspect available snapshots.`,
      );
    }
    assertDirectory(snapshotStat, snapshotDir, "SQLite snapshot");
    if (await lstatIfExists(path.join(snapshotDir, SNAPSHOT_PENDING_FILENAME))) {
      const snapshotState = await classifySnapshotDirectory(snapshotDir);
      if (snapshotState === "complete-pending") {
        await recoverCompletePendingSnapshot({
          allowedDatabaseRoles: this.#allowedDatabaseRoles,
          repositoryIdentity: repositoryStat,
          repositoryPath: this.#repositoryPath,
          snapshotPath: snapshotDir,
          validationRootPath: this.#validationRootPath,
        });
      }
    }
    return snapshotDir;
  }
}

async function readVerifiedSnapshotManifest(snapshotDir: string): Promise<SnapshotManifest> {
  await assertSnapshotContents(snapshotDir);
  return await readSnapshotManifest(snapshotDir);
}

function assertArtifactMatchesManifest(
  artifactPath: string,
  artifact: SnapshotArtifactDigest,
  manifest: SnapshotManifest,
): void {
  if (artifact.sizeBytes !== manifest.artifact.sizeBytes) {
    throw new Error(
      `Snapshot artifact size mismatch for ${artifactPath}: expected ${manifest.artifact.sizeBytes}, got ${artifact.sizeBytes}`,
    );
  }
  if (artifact.sha256 !== manifest.artifact.sha256) {
    throw new Error(
      `Snapshot artifact hash mismatch for ${artifactPath}: expected ${manifest.artifact.sha256}, got ${artifact.sha256}`,
    );
  }
}

function assertAllowedDatabaseRole(
  manifest: SnapshotManifest,
  allowedRoles: readonly SnapshotDatabaseIdentity["role"][] | undefined,
): void {
  if (!allowedRoles || allowedRoles.includes(manifest.database.role)) {
    return;
  }
  throw new Error(
    `SQLite snapshot database role ${manifest.database.role} is not allowed for this operation.`,
  );
}

async function verifySnapshotDatabaseFile(
  artifactPath: string,
  expectedIdentity: FileIdentityStat,
  manifest: SnapshotManifest,
  validationRootPath: string,
): Promise<void> {
  const beforeOpen = await fs.lstat(artifactPath, { bigint: true });
  if (
    beforeOpen.isSymbolicLink() ||
    !beforeOpen.isFile() ||
    beforeOpen.nlink > 1n ||
    !sameFileIdentity(expectedIdentity, beforeOpen)
  ) {
    throw new Error(`Snapshot artifact changed before SQLite verification: ${artifactPath}`);
  }

  const validationRootIdentity = await lstatIfExists(validationRootPath);
  if (!validationRootIdentity) {
    throw new Error(
      `SQLite validation root does not exist: ${validationRootPath}. Create a private directory there or pass an existing directory with \`--scratch\`.`,
    );
  }
  assertDirectory(validationRootIdentity, validationRootPath, "SQLite validation root");
  const canonicalValidationRootPath = await fs.realpath(validationRootPath);
  await withPrivateSqliteStagingDirectory({
    rootReceipt: {
      path: canonicalValidationRootPath,
      realPath: canonicalValidationRootPath,
      identity: validationRootIdentity,
      exactIdentity: validationRootIdentity,
    },
    prefix: ".tmp-verify-",
    allowedEntries: VALIDATION_STAGING_ENTRIES,
    operation: async (validationDir) => {
      const validationPath = path.join(validationDir, SNAPSHOT_SQLITE_FILENAME);
      const validationArtifact = await copySnapshotArtifact(
        path.dirname(artifactPath),
        validationPath,
      );
      assertArtifactMatchesManifest(validationPath, validationArtifact, manifest);
      const database = openNodeSqliteDatabase(validationPath, {
        allowExtension: true,
        readOnly: true,
      });
      try {
        database.exec("PRAGMA busy_timeout = 30000; PRAGMA trusted_schema = OFF;");
        await loadSqliteVecExtension({ db: database });
        assertSqliteIntegrity(database, artifactPath);
        buildSnapshotValidator(manifest.database)(database, artifactPath);
        const userVersion = readSqliteUserVersion(database);
        if (userVersion !== manifest.database.userVersion) {
          throw new Error(
            `Snapshot database user_version mismatch for ${artifactPath}: expected ${manifest.database.userVersion}, got ${userVersion}`,
          );
        }
      } finally {
        database.close();
      }
      const validatedArtifact = await hashSnapshotArtifact(validationDir);
      if (!sameFileIdentity(validationArtifact.identity, validatedArtifact.identity)) {
        throw new Error(`Snapshot validation copy changed: ${validationPath}`);
      }
      assertArtifactMatchesManifest(validationPath, validatedArtifact, manifest);
    },
  });
  const afterOpen = await fs.lstat(artifactPath, { bigint: true });
  if (
    afterOpen.isSymbolicLink() ||
    !afterOpen.isFile() ||
    afterOpen.nlink > 1n ||
    !sameFileIdentity(expectedIdentity, afterOpen)
  ) {
    throw new Error(`Snapshot artifact changed during SQLite verification: ${artifactPath}`);
  }
  const verifiedArtifact = await hashSnapshotArtifact(path.dirname(artifactPath));
  if (!sameFileIdentity(expectedIdentity, verifiedArtifact.identity)) {
    throw new Error(`Snapshot artifact changed after SQLite verification: ${artifactPath}`);
  }
  assertArtifactMatchesManifest(artifactPath, verifiedArtifact, manifest);
}

function buildDatabaseManifest(
  identity: SnapshotDatabaseIdentity,
  sourcePath: string,
  userVersion: number,
): SnapshotDatabaseManifest {
  const basename = path.basename(sourcePath);
  if (identity.role === "global") {
    return { role: "global", basename, userVersion };
  }
  if (identity.role === "agent") {
    return { role: "agent", agentId: identity.agentId, basename, userVersion };
  }
  return { role: "generic", id: identity.id, basename, userVersion };
}

async function ensurePrivateDirectory(directoryPath: string, scopeLabel: string) {
  let expectedExistingIdentity: BigIntStats | undefined;
  if (process.platform !== "win32") {
    expectedExistingIdentity = await lstatIfExists(directoryPath);
    if (expectedExistingIdentity) {
      assertDirectory(expectedExistingIdentity, directoryPath, scopeLabel);
      // Repair only after ownership and ancestors prove another user cannot
      // redirect chmod, then bind the durability pin to that exact directory.
      const realPath = await assertTrustedStagingRoot(expectedExistingIdentity, directoryPath, {
        allowModeRepair: true,
      });
      assertExactDirectoryIdentitySync(directoryPath, {
        dev: expectedExistingIdentity.dev,
        ino: expectedExistingIdentity.ino,
        realPath,
      });
      applyPrivateModeSync(directoryPath, SNAPSHOT_DIRECTORY_MODE);
    }
  }
  const receipt = await ensureDurableDirectory({
    directoryPath,
    label: scopeLabel,
    expectedExistingIdentity,
    create: async (targetPath) => {
      if (process.platform === "win32") {
        const parentResult = await ensureAbsoluteDirectory(path.dirname(targetPath), {
          mode: SNAPSHOT_DIRECTORY_MODE,
          scopeLabel,
        });
        if (!parentResult.ok) {
          throw parentResult.error;
        }
        try {
          await createPrivateSqliteDirectory(targetPath);
          return;
        } catch (error) {
          if (!isPrivateDirectoryAlreadyExists(error)) {
            throw error;
          }
        }
      }
      const result = await ensureAbsoluteDirectory(targetPath, {
        mode: SNAPSHOT_DIRECTORY_MODE,
        scopeLabel,
      });
      if (!result.ok) {
        throw result.error;
      }
      applyPrivateModeSync(result.path, SNAPSHOT_DIRECTORY_MODE);
    },
  });
  requireDirectorySync(receipt.parentSync, scopeLabel);
  return receipt;
}

async function ensureRestoreParentDirectory(directoryPath: string) {
  const receipt = await ensureDurableDirectory({
    directoryPath,
    label: "SQLite restore target",
    create: async (targetPath) => {
      const result = await ensureAbsoluteDirectory(targetPath, {
        mode: SNAPSHOT_DIRECTORY_MODE,
        scopeLabel: "SQLite restore target",
      });
      if (!result.ok) {
        throw result.error;
      }
    },
  });
  requireDirectorySync(receipt.parentSync, "SQLite restore target");
  return receipt;
}

async function publishSnapshotEntryNoOverwrite(
  sourcePath: string,
  targetPath: string,
  entryName: string,
  publishedEntries: Map<string, FileIdentityStat>,
): Promise<void> {
  let publication: Awaited<ReturnType<typeof publishFileNoClobber>>;
  try {
    publication = await publishFileNoClobber(sourcePath, targetPath, {
      strategy: "link-or-copy",
      moveSource: true,
      durability: "fail-closed",
    });
  } catch (error) {
    const details = getPublishFileExclusiveFailureDetails(error);
    if (details?.targetCreated && details.cleanup !== "removed") {
      const [currentSource, currentTarget] = await Promise.all([
        fs.lstat(sourcePath, { bigint: true }).catch(() => undefined),
        fs.lstat(targetPath, { bigint: true }).catch(() => undefined),
      ]);
      const matchesReceipt =
        details.exactTargetIdentity &&
        currentTarget &&
        sameFileIdentity(details.exactTargetIdentity, currentTarget);
      const matchesSource =
        currentSource && currentTarget && sameFileIdentity(currentSource, currentTarget);
      if (currentTarget && (matchesReceipt || matchesSource)) {
        publishedEntries.set(entryName, currentTarget);
      }
    }
    throw error;
  }
  const expectedTargetIdentity = publication.exactIdentity;
  publishedEntries.set(entryName, expectedTargetIdentity);
  const initialTargetIdentity = await fs.lstat(targetPath, { bigint: true });
  if (!sameFileIdentity(expectedTargetIdentity, initialTargetIdentity)) {
    throw new Error(`SQLite snapshot entry changed during publication: ${targetPath}`);
  }
  const finalTargetIdentity = await fs.lstat(targetPath, { bigint: true });
  if (!sameFileIdentity(initialTargetIdentity, finalTargetIdentity)) {
    throw new Error(`SQLite snapshot entry changed after publication: ${targetPath}`);
  }
}

async function assertSnapshotContents(snapshotDir: string, allowPending = false): Promise<void> {
  const expected = new Set([SNAPSHOT_MANIFEST_FILENAME, SNAPSHOT_SQLITE_FILENAME]);
  const entries = await fs.readdir(snapshotDir, { withFileTypes: true });
  for (const entry of entries) {
    if (allowPending && entry.name === SNAPSHOT_PENDING_FILENAME) {
      readPendingSnapshotIdentity(path.join(snapshotDir, entry.name));
      continue;
    }
    if (!expected.delete(entry.name)) {
      throw new Error(
        `SQLite snapshot contains unexpected entry: ${path.join(snapshotDir, entry.name)}`,
      );
    }
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw new Error(
        `SQLite snapshot entry must be a regular file: ${path.join(snapshotDir, entry.name)}`,
      );
    }
    const stat = await fs.lstat(path.join(snapshotDir, entry.name));
    if (stat.nlink > 1) {
      throw new Error(
        `SQLite snapshot entry must not be hardlinked: ${path.join(snapshotDir, entry.name)}`,
      );
    }
  }
  if (expected.size > 0) {
    throw new Error(`SQLite snapshot is missing ${[...expected].join(", ")}: ${snapshotDir}`);
  }
}

type SnapshotDirectoryState = "committed" | "complete-pending" | "incomplete";

async function classifySnapshotDirectory(snapshotDir: string): Promise<SnapshotDirectoryState> {
  const entries = await fs.readdir(snapshotDir, { withFileTypes: true });
  const knownEntries = new Set([
    SNAPSHOT_MANIFEST_FILENAME,
    SNAPSHOT_PENDING_FILENAME,
    SNAPSHOT_SQLITE_FILENAME,
  ]);
  for (const entry of entries) {
    if (!knownEntries.has(entry.name) || entry.isSymbolicLink() || !entry.isFile()) {
      throw new Error(
        `SQLite snapshot contains unexpected incomplete entry: ${path.join(snapshotDir, entry.name)}`,
      );
    }
  }
  const names = new Set(entries.map((entry) => entry.name));
  if (names.size === 0) {
    return "incomplete";
  }
  if (!names.has(SNAPSHOT_PENDING_FILENAME)) {
    return "committed";
  }
  const complete = names.has(SNAPSHOT_MANIFEST_FILENAME) && names.has(SNAPSHOT_SQLITE_FILENAME);
  return complete ? "complete-pending" : "incomplete";
}

type PendingSnapshotCommitParams = {
  allowedDatabaseRoles: readonly SnapshotDatabaseIdentity["role"][] | undefined;
  repositoryIdentity: FileIdentityStat;
  repositoryPath: string;
  snapshotPath: string;
  validationRootPath: string;
  snapshotDirectory: PinnedDirectory;
  expected?: { manifest: SnapshotManifest; pendingIdentity: BigIntStats };
};

async function recoverCompletePendingSnapshot(
  params: Omit<PendingSnapshotCommitParams, "snapshotDirectory" | "expected">,
): Promise<SnapshotManifest> {
  const trustedRepositoryPath = await assertTrustedStagingRoot(
    params.repositoryIdentity,
    params.repositoryPath,
  );
  await assertDirectoryIdentity(trustedRepositoryPath, params.repositoryIdentity);
  const snapshotDirectory = await pinDirectory(params.snapshotPath, {
    label: "SQLite pending snapshot directory",
  });
  try {
    await assertPrivateStagingDirectory(
      snapshotDirectory.receipt.exactIdentity,
      params.snapshotPath,
    );
    return await commitPendingSnapshot({
      ...params,
      repositoryPath: trustedRepositoryPath,
      snapshotDirectory,
    });
  } finally {
    await snapshotDirectory.close().catch(() => undefined);
  }
}

async function commitPendingSnapshot(
  params: PendingSnapshotCommitParams,
): Promise<SnapshotManifest> {
  const { snapshotPath, snapshotDirectory, expected } = params;
  const scopeLabel = expected ? "SQLite snapshot directory" : "SQLite pending snapshot directory";
  await snapshotDirectory.assertCurrent();
  await assertSnapshotContents(snapshotPath, true);
  const manifest = await readSnapshotManifest(snapshotPath);
  if (expected && !isDeepStrictEqual(manifest, expected.manifest)) {
    throw new Error(`SQLite snapshot manifest changed during publication: ${snapshotPath}`);
  }
  assertAllowedDatabaseRole(manifest, params.allowedDatabaseRoles);
  const artifact = await hashSnapshotArtifact(snapshotPath);
  const artifactPath = path.join(snapshotPath, SNAPSHOT_SQLITE_FILENAME);
  assertArtifactMatchesManifest(artifactPath, artifact, manifest);
  await verifySnapshotDatabaseFile(
    artifactPath,
    artifact.identity,
    manifest,
    params.validationRootPath,
  );
  if (!expected) {
    requireDirectorySync(await snapshotDirectory.sync(), scopeLabel);
  }

  // A creator and a recovery reader can commit the same verified payloads.
  const pendingPath = path.join(snapshotPath, SNAPSHOT_PENDING_FILENAME);
  const pendingIdentity = readPendingSnapshotIdentity(pendingPath);
  if (pendingIdentity) {
    if (expected && !sameFileIdentity(expected.pendingIdentity, pendingIdentity)) {
      throw new Error(`SQLite snapshot pending marker changed: ${pendingPath}`);
    }
    await snapshotDirectory.assertCurrent();
    const currentPendingIdentity = readPendingSnapshotIdentity(pendingPath);
    if (currentPendingIdentity) {
      if (!sameFileIdentity(pendingIdentity, currentPendingIdentity)) {
        throw new Error(`SQLite snapshot pending marker changed: ${pendingPath}`);
      }
      try {
        fsSync.unlinkSync(pendingPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    }
  }

  requireDirectorySync(await snapshotDirectory.sync(), scopeLabel);
  await snapshotDirectory.assertCurrent();
  const committedManifest = await readSnapshotManifest(snapshotPath);
  if (!isDeepStrictEqual(committedManifest, manifest)) {
    const phase = expected ? "after commit" : "during recovery";
    throw new Error(`SQLite snapshot manifest changed ${phase}: ${snapshotPath}`);
  }
  const committedArtifact = await hashSnapshotArtifact(snapshotPath);
  assertArtifactMatchesManifest(artifactPath, committedArtifact, committedManifest);
  await assertSnapshotContents(snapshotPath);
  await snapshotDirectory.assertCurrent();
  await assertDirectoryIdentity(params.repositoryPath, params.repositoryIdentity);
  return committedManifest;
}

function readPendingSnapshotIdentity(pendingPath: string): BigIntStats | undefined {
  const identity = lstatIfExistsSync(pendingPath);
  if (identity && (identity.isSymbolicLink() || !identity.isFile() || identity.nlink > 1n)) {
    throw new Error(`SQLite snapshot pending marker is unsafe: ${pendingPath}`);
  }
  return identity;
}

async function lstatIfExists(pathname: string): Promise<BigIntStats | undefined> {
  try {
    return await fs.lstat(pathname, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function lstatIfExistsSync(pathname: string): BigIntStats | undefined {
  try {
    return fsSync.lstatSync(pathname, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

async function removePrivateDirectoryIfOwned(
  directoryPath: string,
  expectedIdentity: BigIntStats,
  allowedEntries: ReadonlySet<string>,
): Promise<boolean> {
  const currentIdentity = await lstatIfExists(directoryPath);
  if (!currentIdentity) {
    return false;
  }
  if (
    currentIdentity.isSymbolicLink() ||
    !currentIdentity.isDirectory() ||
    !sameFileIdentity(currentIdentity, expectedIdentity)
  ) {
    throw new Error(`Private SQLite staging directory changed before cleanup: ${directoryPath}`);
  }
  const entries = await fs.readdir(directoryPath, { withFileTypes: true });
  const verifiedPaths: string[] = [];
  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);
    if (!allowedEntries.has(entry.name) || entry.isSymbolicLink() || !entry.isFile()) {
      throw new Error(`Private SQLite staging directory has unexpected entry: ${entryPath}`);
    }
    const stat = await fs.lstat(entryPath);
    if (stat.nlink > 1) {
      throw new Error(`Private SQLite staging file must not be hardlinked: ${entryPath}`);
    }
    verifiedPaths.push(entryPath);
  }
  await Promise.all(verifiedPaths.map(async (entryPath) => await fs.unlink(entryPath)));
  await fs.rmdir(directoryPath);
  return true;
}

async function withPrivateSqliteStagingDirectory<T>(options: {
  rootReceipt: DirectoryReceipt<Stats | BigIntStats> & Pick<ExactDirectoryReceipt, "exactIdentity">;
  prefix: string;
  allowedEntries: ReadonlySet<string>;
  operation: (directoryPath: string, directoryIdentity: BigIntStats) => Promise<T>;
}): Promise<T> {
  const trustedRootPath = await assertTrustedStagingRoot(
    options.rootReceipt.exactIdentity,
    options.rootReceipt.path,
  );
  await assertDirectoryIdentity(trustedRootPath, options.rootReceipt.exactIdentity);
  const directoryPath = await createPrivateSqliteTempDirectory(trustedRootPath, options.prefix);
  const directoryIdentity = await fs.lstat(directoryPath, { bigint: true });

  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    applyPrivateModeSync(directoryPath, SNAPSHOT_DIRECTORY_MODE);
    await assertPrivateStagingDirectory(directoryIdentity, directoryPath);
    await assertDirectoryIdentity(trustedRootPath, options.rootReceipt.exactIdentity);
    outcome = {
      ok: true,
      value: await options.operation(directoryPath, directoryIdentity),
    };
  } catch (error) {
    outcome = { ok: false, error };
  }

  try {
    const removed = await removePrivateDirectoryIfOwned(
      directoryPath,
      directoryIdentity,
      options.allowedEntries,
    );
    if (!removed) {
      throw new Error(`Private SQLite staging directory disappeared: ${directoryPath}`);
    }
  } catch (error) {
    if (!outcome.ok) {
      throw new AggregateError(
        [outcome.error, error],
        `SQLite staging operation and cleanup both failed: ${directoryPath}`,
        { cause: error },
      );
    }
    throw new Error(`Failed to clean private SQLite staging directory: ${directoryPath}`, {
      cause: error,
    });
  }
  requireDirectorySync(await syncDirectory(options.rootReceipt), "Private SQLite staging root");
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.value;
}

/** Create or strictly admit a Git repository through the local snapshot root trust policy. */
export async function ensurePrivateSnapshotRepositoryRoot(
  rootPath: string,
  admit?: () => Promise<void>,
): Promise<string> {
  const identity =
    (await lstatIfExists(rootPath)) ??
    (await ensurePrivateDirectory(rootPath, "Git backup repository")).exactIdentity;
  await assertTrustedStagingRoot(identity, rootPath);
  await admit?.();
  const receipt = await ensurePrivateDirectory(rootPath, "Git backup repository");
  const trustedRootPath = await assertTrustedStagingRoot(receipt.exactIdentity, rootPath);
  if (process.platform !== "win32" && ((await fs.stat(trustedRootPath)).mode & 0o077) !== 0) {
    createSubsystemLogger("backup").warn(
      `Backup repository is still accessible to other users because its filesystem ignored chmod: ${trustedRootPath}. Run chmod 700 ${shellEscape(trustedRootPath)} or move it to storage that supports owner-only permissions.`,
    );
  }
  return trustedRootPath;
}

async function removePublishedSnapshotDirectoryIfOwned(
  directoryPath: string,
  expectedIdentity: FileIdentityStat,
  publishedEntries: ReadonlyMap<string, FileIdentityStat>,
): Promise<boolean> {
  const currentIdentity = await lstatIfExists(directoryPath);
  if (
    !currentIdentity ||
    currentIdentity.isSymbolicLink() ||
    !currentIdentity.isDirectory() ||
    !sameFileIdentity(currentIdentity, expectedIdentity)
  ) {
    return false;
  }
  const entries = await fs.readdir(directoryPath, { withFileTypes: true });
  for (const entry of entries) {
    const expectedEntryIdentity = publishedEntries.get(entry.name);
    if (!expectedEntryIdentity || entry.isSymbolicLink() || !entry.isFile()) {
      continue;
    }
    const entryPath = path.join(directoryPath, entry.name);
    const currentEntryIdentity = await fs.lstat(entryPath, { bigint: true });
    if (sameFileIdentity(currentEntryIdentity, expectedEntryIdentity)) {
      await fs.unlink(entryPath);
    }
  }
  if ((await fs.readdir(directoryPath)).length > 0) {
    return false;
  }
  await fs.rmdir(directoryPath);
  return true;
}
