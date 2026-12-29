import fsNode from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  withDeferredPluginConfigRollback,
  withDeferredPluginMigrationsCurrent,
  type DeferredPluginMigration,
} from "../infra/deferred-plugin-migrations.js";
import { isMissingPathError } from "../infra/errors.js";
import { root as createFsRoot, type Root as FsSafeRoot } from "../infra/fs-safe.js";
import { recordUpdateDoctorConfigFileWrite } from "../infra/update-doctor-config-capture.js";
import { isPathInside } from "../security/scan-paths.js";
import { prepareConfigFileWrite } from "./backup-rotation.js";
import {
  ConfigIncludeError,
  hashConfigIncludeRaw,
  resolveConfigIncludeWritePath,
} from "./includes.js";
import { hashConfigRaw } from "./io.read-helpers.js";
import type { ConfigWriteOptions } from "./io.types.js";
import { recoverConfigWriteFailure } from "./io.write-errors.js";
import {
  captureConfigFileWritePathProof,
  createConfigFileWriteGuard,
  rollbackConfigFileWriteIfUnchanged,
  type ConfigFileRollbackPublication,
  type ConfigFileWriteRollbackProof,
} from "./io.write-safety.js";
import { warnIfJSON5CommentsWillBeStripped } from "./json5-comments.js";
import { ConfigMutationConflictError } from "./mutation-conflict.js";
import { preparePluginCohortConfigPublication } from "./plugin-cohort-publication.js";
import type { ConfigFileSnapshot } from "./types.js";
import { rejectConfigNonFiniteNumbers } from "./value-tree.js";
import { createConfigWriteAuthorityGuard } from "./write-authority.js";

export function formatJsonFileValue(value: unknown): string {
  rejectConfigNonFiniteNumbers(value);
  return `${JSON.stringify(value, null, 2)}\n`;
}

type RootBoundIncludeFile = {
  absolutePath: string;
  relativePath: string;
  root: FsSafeRoot;
};

async function resolveRootBoundIncludeFile(params: {
  configPath: string;
  includePath: string;
  allowedRoots: readonly string[];
}): Promise<RootBoundIncludeFile> {
  const absolutePath = resolveConfigIncludeWritePath(params);
  const candidateRoots = [path.dirname(params.configPath), ...params.allowedRoots];
  for (const candidateRoot of candidateRoots) {
    const rootReal = await fs.realpath(candidateRoot).catch(() => null);
    if (!rootReal || !isPathInside(rootReal, absolutePath)) {
      continue;
    }
    const relativePath = path.relative(rootReal, absolutePath);
    if (
      !relativePath ||
      path.isAbsolute(relativePath) ||
      relativePath.split(path.sep)[0] === ".."
    ) {
      continue;
    }
    return {
      absolutePath,
      relativePath,
      root: await createFsRoot(rootReal, {
        hardlinks: "reject",
        mkdir: true,
        mode: 0o600,
        symlinks: "reject",
      }),
    };
  }
  throw new Error(`Config include write path has no approved existing root: ${absolutePath}`);
}

export async function resolveExpectedRootBoundIncludeFile(params: {
  configPath: string;
  includePath: string;
  allowedRoots: readonly string[];
  expectedAbsolutePath: string;
}): Promise<RootBoundIncludeFile> {
  let target: RootBoundIncludeFile;
  try {
    target = await resolveRootBoundIncludeFile(params);
  } catch (error) {
    if (
      error instanceof ConfigIncludeError ||
      (error instanceof Error &&
        error.message.startsWith("Config include write path has no approved existing root:"))
    ) {
      throw new ConfigMutationConflictError("included config target changed since last load", {
        retryable: false,
      });
    }
    throw error;
  }
  if (path.normalize(target.absolutePath) !== path.normalize(params.expectedAbsolutePath)) {
    throw new ConfigMutationConflictError("included config target changed since last load", {
      retryable: false,
    });
  }
  return target;
}

export async function readRootBoundFileRawIfExists(
  target: RootBoundIncludeFile,
): Promise<string | null> {
  try {
    return await target.root.readText(target.relativePath);
  } catch (error) {
    if (isMissingPathError(error)) {
      return null;
    }
    throw error;
  }
}

async function assertRootConfigStillMatchesSnapshot(snapshot: ConfigFileSnapshot): Promise<void> {
  let currentRaw: string | null = null;
  try {
    currentRaw = await fs.readFile(snapshot.path, "utf-8");
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
  }
  const currentHash = hashConfigIncludeRaw(currentRaw);
  const expectedHash = hashConfigIncludeRaw(snapshot.exists ? (snapshot.raw ?? null) : null);
  if (currentHash !== expectedHash) {
    throw new ConfigMutationConflictError("config changed while preparing include write");
  }
}

export async function assertIncludeGraphStillMatchesSnapshot(params: {
  snapshot: ConfigFileSnapshot;
  writeOptions: ConfigWriteOptions | undefined;
  includePath: string;
  includeHash: string;
}): Promise<void> {
  let contentChanged = false;
  for (const [includePath, capturedHash] of Object.entries(
    params.writeOptions?.includeFileHashesForWrite ?? {},
  )) {
    const expectedTarget = params.writeOptions?.includeFileTargetsForWrite?.[includePath];
    if (!expectedTarget) {
      throw new ConfigMutationConflictError("included config target changed since last load", {
        retryable: false,
      });
    }
    const target = await resolveExpectedRootBoundIncludeFile({
      configPath: params.snapshot.path,
      includePath,
      allowedRoots: [path.dirname(expectedTarget)],
      expectedAbsolutePath: expectedTarget,
    });
    const expectedHash = includePath === params.includePath ? params.includeHash : capturedHash;
    const currentRaw = await readRootBoundFileRawIfExists(target);
    if (hashConfigIncludeRaw(currentRaw) !== expectedHash) {
      if (currentRaw === null) {
        throw new ConfigMutationConflictError("included config changed while preparing write", {
          retryable: false,
        });
      }
      contentChanged = true;
    }
  }
  await assertRootConfigStillMatchesSnapshot(params.snapshot);
  if (contentChanged) {
    throw new ConfigMutationConflictError("included config changed while preparing write");
  }
}

type IncludePublicationProof = ReturnType<typeof captureConfigFileWritePathProof> & {
  captureRollbackProof: () => ConfigFileWriteRollbackProof;
  withPublication?: ConfigFileRollbackPublication;
};

export async function rollbackJsonFileWriteIfUnchanged(params: {
  target: RootBoundIncludeFile;
  previousRaw: string | null;
  committedRaw: string | null;
  pathProof: IncludePublicationProof;
}): Promise<boolean> {
  const restored = await rollbackConfigFileWriteIfUnchanged({
    configPath: params.target.absolutePath,
    previousSnapshot: {
      path: params.target.absolutePath,
      exists: params.previousRaw !== null,
      raw: params.previousRaw,
    },
    committedHash: hashConfigRaw(params.committedRaw),
    fsModule: fsNode,
    ...params.pathProof.captureRollbackProof(),
    preserveDirectoryMode: true,
    durable: true,
    destinationHardlinks: "reject",
    withPublication: params.pathProof.withPublication,
  });
  if (restored) {
    recordUpdateDoctorConfigFileWrite(
      params.target.absolutePath,
      hashConfigRaw(params.committedRaw),
      hashConfigRaw(params.previousRaw),
    );
  }
  return restored;
}

export async function writeRootBoundJsonFile(params: {
  env: NodeJS.ProcessEnv;
  databaseAccess?: ConfigWriteOptions["databaseAccess"];
  deferredPluginMigrations?: readonly DeferredPluginMigration[];
  configPath: string;
  includePath: string;
  includeBoundaryPath?: readonly string[];
  allowedRoots: readonly string[];
  expectedTargetPath: string;
  value: unknown;
  expectedRaw: string | null;
  includeGraph: {
    rootPath?: string;
    hashes: Record<string, string>;
    targets: Record<string, string>;
  };
  assertIncludeGraphForWrite: (committedHash?: string) => Promise<void>;
  assertConfigPathForWrite: () => void;
  assertOwnerForRollback: () => void;
  preCommitRuntimePreflight?: () => Promise<unknown>;
  beforeCommit?: () => void | Promise<void>;
  assertBeforePublish?: () => void;
  skipOutputLogs?: boolean;
  skipBackup?: boolean;
}): Promise<IncludePublicationProof> {
  params.assertConfigPathForWrite();
  await params.preCommitRuntimePreflight?.();
  params.assertConfigPathForWrite();
  const targetAtCommit = await resolveExpectedRootBoundIncludeFile({
    configPath: params.configPath,
    includePath: params.includePath,
    allowedRoots: params.allowedRoots,
    expectedAbsolutePath: params.expectedTargetPath,
  });
  params.assertConfigPathForWrite();
  await params.assertIncludeGraphForWrite();
  params.assertConfigPathForWrite();
  const currentRaw = await readRootBoundFileRawIfExists(targetAtCommit);
  params.assertConfigPathForWrite();
  const currentHash = hashConfigIncludeRaw(currentRaw);
  if (currentHash !== hashConfigIncludeRaw(params.expectedRaw)) {
    throw new ConfigMutationConflictError("included config changed while preparing write", {
      retryable: currentRaw !== null,
    });
  }
  const pathProof = captureConfigFileWritePathProof(
    params.includePath,
    targetAtCommit.absolutePath,
    fsNode,
  );
  const assertCurrent = createConfigWriteAuthorityGuard(() => {
    params.assertConfigPathForWrite();
    pathProof.assertCurrent();
  });
  const content = formatJsonFileValue(params.value);
  params.assertConfigPathForWrite();
  warnIfJSON5CommentsWillBeStripped({
    raw: currentRaw,
    filePath: targetAtCommit.absolutePath,
    skipOutputLogs: params.skipOutputLogs,
  });
  const publication: { phase: "unpublished" | "removed" | "published" } = { phase: "unpublished" };
  const writeGuard = createConfigFileWriteGuard(
    targetAtCommit.absolutePath,
    fsNode,
    assertCurrent,
    {
      snapshot: { path: targetAtCommit.absolutePath, exists: currentRaw !== null, raw: currentRaw },
      includeGraph: params.includeGraph,
      validateUtf8: true,
      targetPathProof: pathProof,
      preserveDirectoryMode: true,
      onRootRemoved: () => {
        publication.phase = "removed";
      },
      onRootPublished: () => {
        publication.phase = "published";
      },
    },
  );
  const publicationProof: IncludePublicationProof = {
    ...pathProof,
    assertCurrent: () => {
      params.assertOwnerForRollback();
      writeGuard.assertPublishedIdentity();
    },
    captureRollbackProof: () => writeGuard.captureRollbackProof(params.assertOwnerForRollback),
    withPublication: (publish, didMutate) =>
      params.databaseAccess === "none"
        ? publish()
        : withDeferredPluginConfigRollback(
            {
              configPath: params.configPath,
              env: params.env,
              assertCurrent: params.assertOwnerForRollback,
            },
            publish,
            didMutate,
          ),
  };
  try {
    await using preparedFile = await prepareConfigFileWrite({
      configPath: targetAtCommit.absolutePath,
      previousRaw: params.skipBackup ? null : currentRaw,
      content,
      warn: (message) => {
        if (!params.skipOutputLogs) {
          console.warn(message);
        }
      },
      fsModule: writeGuard.fileSystem,
      assertCurrent: writeGuard.assertCurrent,
      assertBeforeMutation: writeGuard.assertBeforeMutation,
      onDestinationState: writeGuard.onDestinationState,
      destinationHardlinks: "reject",
      durable: true,
    });
    await params.beforeCommit?.();
    preparePluginCohortConfigPublication(
      {
        rootConfigPath: params.configPath,
        filePath: params.includePath,
        targetPath: targetAtCommit.absolutePath,
        pathSnapshot: pathProof.snapshot,
        beforeRaw: currentRaw,
        afterRaw: content,
        ...(params.includeBoundaryPath
          ? {
              include: {
                boundaryPath: [...params.includeBoundaryPath],
                includePath: params.includePath,
              },
            }
          : {}),
      },
      writeGuard.assertCurrent,
    );
    writeGuard.assertCurrent();
    const publish = () => {
      params.assertBeforePublish?.();
      preparedFile.publish();
      publication.phase = "published";
      recordUpdateDoctorConfigFileWrite(
        targetAtCommit.absolutePath,
        hashConfigRaw(currentRaw),
        hashConfigRaw(content),
      );
    };
    if (params.databaseAccess === "none") {
      publish();
    } else {
      withDeferredPluginMigrationsCurrent(
        {
          env: params.env,
          configPath: params.configPath,
          expectedPending: params.deferredPluginMigrations,
          phase: "config include publication",
        },
        publish,
      );
    }
    await params.assertIncludeGraphForWrite(hashConfigIncludeRaw(content));
    writeGuard.assertCurrent();
    writeGuard.assertPublishedIdentity();
  } catch (error) {
    if (publication.phase === "unpublished") {
      throw error;
    }
    return await recoverConfigWriteFailure({
      configPath: targetAtCommit.absolutePath,
      publication: publication.phase === "removed" ? "partial" : "complete",
      cause: error,
      restoreFile: () =>
        rollbackJsonFileWriteIfUnchanged({
          target: targetAtCommit,
          previousRaw: currentRaw,
          committedRaw: publication.phase === "published" ? content : null,
          pathProof: publicationProof,
        }),
    });
  }
  return publicationProof;
}
