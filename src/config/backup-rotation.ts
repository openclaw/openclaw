import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { tempFile } from "@openclaw/fs-safe/advanced";
import { replaceFileAtomicSync, type ReplaceFileAtomicSyncOptions } from "@openclaw/fs-safe/atomic";
import {
  describeRootFileOpenFailure,
  isRootFileMissingFailure,
  openRootFileSync,
  readFileDescriptorBoundedSync,
} from "../infra/boundary-file-read.js";
import { hasErrnoCode } from "../infra/errors.js";
import { decodeUtf8Input, Utf8InputError } from "../infra/utf8-input.js";
import { ConfigMutationConflictError } from "./mutation-conflict.js";
import { createConfigWriteAuthorityGuard } from "./write-authority.js";

export const CONFIG_BACKUP_COUNT = 5;

type ConfigBackupTransform = (raw: string, configPath: string) => string;
const configBackupTransforms = new AsyncLocalStorage<Map<string, ConfigBackupTransform>>();

export async function runWithConfigBackupTransform<T>(
  paths: readonly string[],
  transform: ConfigBackupTransform,
  run: () => Promise<T>,
): Promise<T> {
  const transforms = new Map(paths.map((pathname) => [pathname, transform]));
  try {
    return await configBackupTransforms.run(transforms, run);
  } finally {
    transforms.clear();
  }
}

const MAX_CONFIG_BACKUP_BYTES = 16 * 1024 * 1024;

export class ConfigBackupInspectionError extends Error {}

function managedBackupPaths(configPath: string) {
  const base = `${configPath}.bak`;
  return Array.from({ length: CONFIG_BACKUP_COUNT }, (_, index) =>
    index === 0 ? base : `${base}.${index}`,
  );
}

function archiveWarning(backupPath: string) {
  return /\.(?:tgz|tar|gz|bz2|xz|zip|7z|zst)$/i.test(backupPath)
    ? `Config backup archive ${backupPath} was preserved and not inspected. Inspect it separately for plaintext credentials before treating the migration as complete.`
    : undefined;
}

export function listConfigBackupPaths(configPath: string): string[] {
  const directory = path.dirname(configPath);
  const prefix = `${path.basename(configPath)}.bak`;
  try {
    return fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.name.startsWith(prefix) && !entry.isDirectory())
      .map((entry) => path.join(directory, entry.name))
      .toSorted();
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return [];
    }
    throw new Error(`Cannot list config backups for ${configPath}`, { cause: error });
  }
}

export function readConfigBackupFile(backupPath: string): string {
  const warning = archiveWarning(backupPath);
  if (warning) {
    throw new ConfigBackupInspectionError(warning);
  }
  const opened = openRootFileSync({
    absolutePath: backupPath,
    rootPath: path.dirname(backupPath),
    boundaryLabel: "config backup directory",
    maxBytes: MAX_CONFIG_BACKUP_BYTES,
    rejectHardlinks: true,
    rejectSymlinks: true,
  });
  if (!opened.ok) {
    throw new ConfigBackupInspectionError(
      `${describeRootFileOpenFailure({ failure: opened, subject: "Config backup", boundaryLabel: "config backup directory", filePath: backupPath })} (regular-file, alias and ${MAX_CONFIG_BACKUP_BYTES}-byte size checks). Restore access or repair the file boundary, then rerun secrets audit/apply.`,
    );
  }
  try {
    return decodeUtf8Input(
      readFileDescriptorBoundedSync(opened.fd, MAX_CONFIG_BACKUP_BYTES),
      `Config backup ${backupPath}`,
    );
  } catch (error) {
    throw new ConfigBackupInspectionError(
      `Config backup ${backupPath} failed ${error instanceof Utf8InputError ? "UTF-8 decoding" : error instanceof RangeError ? `${MAX_CONFIG_BACKUP_BYTES}-byte size validation` : "descriptor reading"}. Repair or restore this file, then rerun secrets audit/apply.`,
    );
  } finally {
    fs.closeSync(opened.fd);
  }
}

export function rewriteConfigBackups(
  configPath: string,
  transform: (raw: string, backupPath: string) => string,
  write: boolean,
  warnings?: string[],
): void {
  const managed = managedBackupPaths(configPath);
  for (const backupPath of listConfigBackupPaths(configPath)) {
    if (!managed.includes(backupPath)) {
      const warning = archiveWarning(backupPath);
      if (warning && warnings && !warnings.includes(warning)) {
        warnings.push(warning);
      }
      continue;
    }
    const raw = readConfigBackupFile(backupPath);
    const content = transform(raw, backupPath);
    if (write && content !== raw) {
      replaceFileAtomicSync({
        filePath: backupPath,
        content,
        mode: 0o600,
        dirMode: "preserve",
        destinationHardlinks: "reject",
        allowDrvfsRenameRecovery: true,
        throwOnCleanupError: true,
        beforeRename: () => {
          if (readConfigBackupFile(backupPath) !== raw) {
            throw new ConfigMutationConflictError("config backup changed during cleanup", {
              retryable: false,
            });
          }
        },
      });
    }
  }
}

export async function rewriteConfigBackupSet(params: {
  configPaths: readonly string[];
  files: ReadonlyMap<string, { raw: string; content: string }>;
  env: NodeJS.ProcessEnv;
  assertCurrent?: () => void;
}): Promise<void> {
  const {
    captureConfigRootWriteTarget,
    createConfigFileWriteGuard,
    rollbackConfigFileWriteIfUnchanged,
  } = await import("./io.write-safety.js");
  const { hashConfigRaw } = await import("./io.read-helpers.js");
  const { withConfigWriteLock } = await import("./write-lock.js");
  const expected = new Map([...params.files].map(([file, value]) => [file, value.raw]));
  const assertCurrent = () => {
    params.assertCurrent?.();
    for (const [file, raw] of expected) {
      if (readConfigBackupFile(file) !== raw) {
        throw new ConfigMutationConflictError("config backup changed during cleanup", {
          retryable: false,
        });
      }
    }
  };
  const publish = async () => {
    const committed: Array<() => Promise<boolean>> = [];
    try {
      assertCurrent();
      for (const [file, { raw, content }] of params.files) {
        if (raw === content) {
          continue;
        }
        const target = captureConfigRootWriteTarget(file, fs);
        const snapshot = { path: file, exists: true, raw };
        let published = false;
        const guard = createConfigFileWriteGuard(file, fs, params.assertCurrent, {
          snapshot,
          targetPathProof: target.pathProof,
          includeGraph: { hashes: {}, targets: {} },
          preserveDirectoryMode: true,
          onRootPublished: () => {
            if (published) {
              return;
            }
            published = true;
            expected.set(file, content);
            const proof = guard.captureRollbackProof(() => target.pathProof.assertCurrent());
            committed.push(() =>
              rollbackConfigFileWriteIfUnchanged({
                configPath: file,
                previousSnapshot: snapshot,
                committedHash: hashConfigRaw(content),
                fsModule: fs,
                preserveDirectoryMode: true,
                destinationHardlinks: "reject",
                ...proof,
              }),
            );
          },
        });
        replaceFileAtomicSync({
          filePath: file,
          content,
          mode: 0o600,
          dirMode: "preserve",
          destinationHardlinks: "reject",
          allowDrvfsRenameRecovery: true,
          throwOnCleanupError: true,
          fileSystem: guard.fileSystem,
          assertBeforeMutation: guard.assertBeforeMutation,
          onDestinationState: guard.onDestinationState,
          beforeRename: assertCurrent,
        });
      }
    } catch (error) {
      const failures: unknown[] = [error];
      for (const rollback of committed.toReversed()) {
        try {
          await rollback();
        } catch (failure) {
          failures.push(failure);
        }
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, "Config backup cleanup and rollback failed", {
          cause: error,
        });
      }
      throw error;
    }
  };
  const paths = [...new Set(params.configPaths)];
  const lock = (index: number): Promise<void> =>
    index === paths.length
      ? publish()
      : withConfigWriteLock(paths[index]!, () => lock(index + 1), params.env, params.assertCurrent);
  await lock(0);
}

export async function prepareConfigFileWrite(
  params: {
    configPath: string;
    content: string;
    previousRaw: string | null;
    warn?: (message: string) => void;
    fsModule: typeof fs;
    assertCurrent?: () => void;
    destinationHardlinks?: "reject";
    durable?: boolean;
  } & Pick<ReplaceFileAtomicSyncOptions, "assertBeforeMutation" | "onDestinationState" | "dirMode">,
) {
  const { configPath, fsModule } = params;
  const assertCurrent = createConfigWriteAuthorityGuard(params.assertCurrent);
  const assertBeforeMutation = createConfigWriteAuthorityGuard(
    params.assertBeforeMutation ?? assertCurrent,
  );
  let backupRotationWarningIssued = false;
  const warnBackupRotationFailure = () => {
    if (backupRotationWarningIssued) {
      return;
    }
    backupRotationWarningIssued = true;
    try {
      params.warn?.(
        "Config backup rotation failed; the config write is continuing without a guaranteed current backup. Before making further config changes, create and verify a backup with `openclaw backup create --verify`.",
      );
    } catch {}
  };
  assertCurrent?.();
  assertBeforeMutation();
  const previousRaw =
    params.previousRaw === null
      ? null
      : (configBackupTransforms.getStore()?.get(configPath)?.(params.previousRaw, configPath) ??
        params.previousRaw);
  let backup: Awaited<ReturnType<typeof tempFile>> | undefined;
  try {
    if (previousRaw !== null) {
      backup = await tempFile({
        rootDir: path.dirname(configPath),
        prefix: "openclaw-config-backup",
        fileName: "original",
      });
      assertCurrent?.();
      await using handle = await fsModule.promises.open(backup.path, "wx", 0o600);
      assertCurrent?.();
      await handle.writeFile(previousRaw, "utf8");
      assertCurrent?.();
      if (params.durable) {
        await handle.sync();
        assertCurrent?.();
      }
    }
  } catch (error) {
    try {
      await backup?.[Symbol.asyncDispose]();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Config backup preparation and cleanup failed",
        { cause: cleanupError },
      );
    }
    backup = undefined;
    assertCurrent?.();
    warnBackupRotationFailure();
  }
  return {
    publish() {
      return replaceFileAtomicSync({
        filePath: configPath,
        content: params.content,
        allowDrvfsRenameRecovery: true,
        dirMode: params.dirMode ?? 0o700,
        mode: 0o600,
        copyFallbackOnPermissionError: true,
        destinationHardlinks: params.destinationHardlinks,
        syncTempFile: params.durable,
        syncParentDir: params.durable,
        fileSystem: fsModule,
        throwOnCleanupError: true,
        assertBeforeMutation,
        onDestinationState: params.onDestinationState,
        beforeRename: () => {
          if (!backup) {
            return;
          }
          const openBackupArtifact = (absolutePath: string) => {
            const opened = openRootFileSync({
              absolutePath,
              rootPath: path.dirname(configPath),
              boundaryLabel: "config backup directory",
              ioFs: fsModule,
            });
            return {
              ...opened,
              [Symbol.dispose]() {
                if (opened.ok) {
                  fsModule.closeSync(opened.fd);
                }
              },
            };
          };
          const captureBackupIdentity = (
            filePath: string,
            fd: number | undefined,
            role: "source" | "destination",
          ) => {
            const captured =
              fd === undefined ? undefined : fsModule.fstatSync(fd, { bigint: true });
            return () => {
              const current = fsModule.lstatSync(filePath, {
                bigint: true,
                throwIfNoEntry: role === "source",
              });
              const held = fd === undefined ? undefined : fsModule.fstatSync(fd, { bigint: true });
              if (
                captured
                  ? [current, held].some(
                      (entry) =>
                        !entry ||
                        !entry.isFile() ||
                        entry.nlink !== 1n ||
                        entry.dev !== captured.dev ||
                        entry.ino !== captured.ino,
                    )
                  : current
              ) {
                throw new ConfigMutationConflictError(`config backup ${role} changed`, {
                  retryable: false,
                });
              }
            };
          };
          const mutateBackupArtifact = (from: string, to?: string) => {
            assertBeforeMutation();
            try {
              using destination = to ? openBackupArtifact(to) : undefined;
              if (destination && !destination.ok && !isRootFileMissingFailure(destination)) {
                warnBackupRotationFailure();
                return;
              }
              using source = openBackupArtifact(from);
              if (!source.ok) {
                if (!isRootFileMissingFailure(source)) {
                  warnBackupRotationFailure();
                }
                return;
              }
              const assertSource = captureBackupIdentity(source.path, source.fd, "source");
              const assertDestination = to
                ? captureBackupIdentity(
                    to,
                    destination?.ok ? destination.fd : undefined,
                    "destination",
                  )
                : undefined;
              const assertBackupCurrent = () => {
                assertBeforeMutation();
                assertSource();
                assertDestination?.();
              };
              assertBackupCurrent();
              if (to) {
                fsModule.fchmodSync(source.fd, 0o600);
                assertBackupCurrent();
                fsModule.renameSync(source.path, to);
              } else {
                fsModule.unlinkSync(source.path);
              }
            } catch (error) {
              assertBeforeMutation();
              if (error instanceof ConfigMutationConflictError) {
                throw error;
              }
              warnBackupRotationFailure();
            }
          };
          const paths = managedBackupPaths(configPath);
          for (let index = paths.length - 1; index >= 0; index--) {
            mutateBackupArtifact(paths[index]!, paths[index + 1]);
          }
          mutateBackupArtifact(backup.path, paths[0]!);
        },
      });
    },
    async [Symbol.asyncDispose]() {
      await backup?.[Symbol.asyncDispose]();
    },
  };
}

interface PreUpdateSnapshotFs {
  writeFile: (
    path: string,
    content: string,
    options: { encoding: "utf-8"; mode: number; flag: "wx" },
  ) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  rm: (path: string) => Promise<void>;
  readFile: (path: string, encoding: "utf-8") => Promise<string>;
  existsSync: (path: string) => boolean;
}

const preUpdateConfigSnapshotsWritten = new Set<string>();

export async function createPreUpdateConfigSnapshot(params: {
  configPath: string;
  fs: PreUpdateSnapshotFs;
}): Promise<void> {
  if (!params.fs.existsSync(params.configPath)) {
    return;
  }
  const snapshotKey = path.resolve(params.configPath);
  if (preUpdateConfigSnapshotsWritten.has(snapshotKey)) {
    return;
  }
  preUpdateConfigSnapshotsWritten.add(snapshotKey);
  const snapshotPath = `${params.configPath}.pre-update`;
  const tempPath = `${snapshotPath}.${randomUUID()}.tmp`;
  try {
    const content = await params.fs.readFile(params.configPath, "utf-8");
    await params.fs.writeFile(tempPath, content, {
      encoding: "utf-8",
      mode: 0o600,
      flag: "wx",
    });
    await params.fs.rename(tempPath, snapshotPath);
  } catch {
    try {
      await params.fs.rm(tempPath);
    } catch {}
    preUpdateConfigSnapshotsWritten.delete(snapshotKey);
  }
}
