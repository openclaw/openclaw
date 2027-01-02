import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  assertDirectoryIdentitySync,
  probePathCaseInsensitiveSync,
  readDirectoryIdentity,
  type DirectoryIdentity,
} from "@openclaw/fs-safe/advanced";
import { sha256File } from "@openclaw/fs-safe/durability";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { root, type Root } from "@openclaw/fs-safe/root";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import type { SkillLibraryFile } from "../../../packages/gateway-protocol/src/schema/skill-library.js";
import { hasErrnoCode, ignoreMissingPath } from "../../infra/errno.js";
import {
  collectNestedErrorCandidates,
  settleWithCleanup,
} from "../../infra/error-graph-internal.js";
import {
  capturePathRemovalGuard,
  removalErrnoCode,
  removePathWithinRoot,
} from "../../infra/fs-safe-remove.js";
import { tryReadJson } from "../../infra/json-files.js";
import { retainMutationAuthority } from "../../infra/mutation-authority.js";
import { retryAsync } from "../../infra/retry.js";
import type { LinuxNodeRuntimeArch } from "../../shared/node-runtime-release.js";
import type { VerifiedSandboxNode } from "../../shared/sandbox-node-runtime.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import {
  decodeSkillLibraryFile,
  prepareSkillBundle,
  readSkillBundleTree,
} from "../library/bundle.js";
import { SkillLibraryError } from "../skill-library-error.js";
import { stageSandboxNode, verifyExistingSandboxNode } from "./sandbox-node-files.js";
import { createSandboxSkillStage } from "./sandbox-skill-stage.js";
import { ensureWritableSkillDirectories } from "./skill-directory-modes.js";
import { shouldSyncSkillPath } from "./skill-paths.js";
import {
  parseSyncedSkillRuntime,
  planSkillRetirement,
  obsoleteSkillDestinations,
  type SyncedSkillGeneration,
  type SyncedGuestCopy,
} from "./workspace-skill-runtime-generation.js";

const fsp = fs.promises;
const MANIFEST = ".openclaw-sync.json";
const GENERATED_IGNORE_MODE_MASK = process.platform === "win32" ? 0o200 : 0o7777;
// NFS renames a deleted file that is still open to this name and removes it on last close.
const NFS_PLACEHOLDER = /^\.nfs[\da-f]{16,}$/u;
export const SKILLS_SYNC_BATCH_SIZE = 8;
const SKILLS_SYNC_COPY_CONCURRENCY = 2;
const DEFERRED_RETIREMENT_ERRORS = new Set([
  "EACCES",
  "EPERM",
  "EBUSY",
  "ENOTEMPTY",
  "EROFS",
  "ENOSPC",
  "EDQUOT",
  "EIO",
  "ESTALE",
]);
const GENERATION_FILE_ERRORS = ["EACCES", "EPERM", "ENOSPC", "EDQUOT", "EIO", "EFBIG", "ENOENT"];

type SkillsSyncTarget = { directory: string; identity: DirectoryIdentity };
type SkillsSyncCopyBatchEntry = {
  source: string;
  destination: string;
  reconcile: boolean;
};
type SkillsSyncCopyBatchFailure = { index: number; message: string };
export type SkillsSyncFilesystemOperation =
  | { operation: "prepare"; directory: string }
  | {
      operation: "verify-node";
      target: SkillsSyncTarget;
      arch: LinuxNodeRuntimeArch;
      cachedStamp?: string;
    }
  | { operation: "remove-manifest"; target: SkillsSyncTarget }
  | {
      operation: "retire-generations";
      target: SkillsSyncTarget;
      qualified: SyncedSkillGeneration[];
      registeredConsumers?: string[];
      settledGuestCopies?: SyncedGuestCopy[];
    }
  | { operation: "remove"; target: SkillsSyncTarget; relativePath: string }
  | {
      operation: "stage-node";
      target: SkillsSyncTarget;
      packageRoot: string;
      arch: LinuxNodeRuntimeArch;
    }
  | {
      operation: "copy";
      target: SkillsSyncTarget;
      source: string;
      destination: string;
      reconcile: boolean;
    }
  | {
      operation: "copy-batch";
      target: SkillsSyncTarget;
      entries: SkillsSyncCopyBatchEntry[];
    }
  | {
      operation: "library";
      target: SkillsSyncTarget;
      destination: string;
      files: SkillLibraryFile[];
    }
  | {
      operation: "generation";
      target: SkillsSyncTarget;
      destination: string;
      files: SkillLibraryFile[];
      revision: string;
    }
  | { operation: "manifest"; target: SkillsSyncTarget; manifest: unknown; durable?: boolean };
type SkillsSyncFilesystemPreparedTarget = {
  target: SkillsSyncTarget;
  manifest: unknown;
  caseSensitive: boolean;
};
export type SkillsSyncFilesystemPrepared =
  | SkillsSyncFilesystemPreparedTarget
  | VerifiedSandboxNode
  | { retirementDeferred: string }
  | { failed: SkillsSyncCopyBatchFailure[] }
  | { generation: Result<void, "write-failed" | "content-mismatch"> };

export async function runSkillsSyncFilesystem(
  request: Extract<SkillsSyncFilesystemOperation, { operation: "prepare" }>,
  assertCurrent: () => void,
  phase: (name: string) => void,
): Promise<SkillsSyncFilesystemPreparedTarget>;
export async function runSkillsSyncFilesystem(
  request: SkillsSyncFilesystemOperation,
  assertCurrent: () => void,
  phase: (name: string) => void,
): Promise<SkillsSyncFilesystemPrepared | undefined>;
export async function runSkillsSyncFilesystem(
  request: SkillsSyncFilesystemOperation,
  assertCurrent: () => void,
  phase: (name: string) => void,
): Promise<SkillsSyncFilesystemPrepared | undefined> {
  if (request.operation === "prepare") {
    await ensureSyncedSkillsDirectory(request.directory, assertCurrent);
    assertCurrent();
    phase("root");
    const identity = await readDirectoryIdentity(request.directory + path.sep + ".");
    const target = await root(request.directory, { assertBeforeMutation: assertCurrent });
    assertDirectoryIdentitySync(request.directory + path.sep + ".", identity);
    assertCurrent();
    phase("gitignore");
    const ignore = await target
      .read(".gitignore", { maxBytes: 2, symlinks: "reject" })
      .catch(() => undefined);
    if (
      ignore?.buffer.toString() !== "*\n" ||
      (ignore.stat.mode & GENERATED_IGNORE_MODE_MASK) !== (0o644 & GENERATED_IGNORE_MODE_MASK)
    ) {
      await target.write(".gitignore", "*\n", { mode: 0o644, durable: false });
    }
    assertCurrent();
    phase("manifest_read");
    const manifest = await tryReadJson<unknown>(path.join(request.directory, MANIFEST));
    const caseSensitive =
      probePathCaseInsensitiveSync(path.join(request.directory, ".gitignore"), {
        allowTemporaryProbe: false,
      }) === false;
    assertDirectoryIdentitySync(request.directory + path.sep + ".", identity);
    assertCurrent();
    return { target: { directory: request.directory, identity }, manifest, caseSensitive };
  }
  const assertMutationCurrent =
    request.operation === "generation" || request.operation === "retire-generations"
      ? retainMutationAuthority(assertCurrent)
      : assertCurrent;
  const target = await root(request.target.directory, {
    assertBeforeMutation: assertMutationCurrent,
  });
  assertDirectoryIdentitySync(request.target.directory + path.sep + ".", request.target.identity);
  switch (request.operation) {
    case "verify-node":
      return await verifyExistingSandboxNode(
        target,
        request.arch,
        assertCurrent,
        request.cachedStamp,
      );
    case "stage-node":
      return await stageSandboxNode(target, request.packageRoot, request.arch, assertCurrent);
    case "remove-manifest":
      await target.remove(MANIFEST, { force: true });
      break;
    case "retire-generations": {
      const manifest = await tryReadJson<unknown>(path.join(request.target.directory, MANIFEST));
      assertMutationCurrent();
      if (!isRecord(manifest)) {
        break;
      }
      const runtime = parseSyncedSkillRuntime(manifest.runtime);
      if (!runtime) {
        break;
      }
      const planned = await planSkillRetirement(
        request.target.directory,
        runtime,
        request.qualified,
        async (arch) => {
          assertMutationCurrent();
          try {
            await verifyExistingSandboxNode(target, arch, assertMutationCurrent);
            return true;
          } catch (error) {
            assertMutationCurrent();
            if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
              throw error;
            }
            return false;
          }
        },
        request.registeredConsumers,
      );
      assertMutationCurrent();
      const copies = runtime.guestCopies ?? [];
      const recorded = copies.map((copy) =>
        request.settledGuestCopies?.some((done) => isDeepStrictEqual(done, copy))
          ? { ...copy, retired: true as const }
          : copy,
      );
      const remaining = recorded.filter((copy) => !copy.retired);
      if (!planned && remaining.length === copies.length) {
        break;
      }
      const retirement = planned ?? { ...runtime };
      if (remaining.length) {
        retirement.guestCopies = remaining;
      } else {
        delete retirement.guestCopies;
      }
      const obsolete = obsoleteSkillDestinations(runtime, retirement, manifest.destinations);
      const next = { ...manifest, runtime: retirement };
      let checkpoint = manifest;
      if (recorded.some((copy, index) => copy !== copies[index])) {
        checkpoint = { ...manifest, runtime: { ...runtime, guestCopies: recorded } };
        await target.writeJson(MANIFEST, checkpoint, { trailingNewline: true, durable: true });
        assertMutationCurrent();
      }
      try {
        for (const destination of obsolete) {
          const settled = recorded.find((copy) => copy.destination === destination);
          if (!settled) {
            await removeSyncedSkillPath(target, destination, assertMutationCurrent);
            continue;
          }
          const folder = path.join(request.target.directory, destination);
          const guard = capturePathRemovalGuard(folder);
          if (!guard) {
            continue;
          }
          if (!(await matchesSyncedSkillHost(folder, settled))) {
            (retirement.guestCopies ??= []).push(settled);
            continue;
          }
          await removeSyncedSkillPath(target, destination, () => {
            assertMutationCurrent();
            guard();
          });
        }
        assertMutationCurrent();
        await target.writeJson(MANIFEST, next, { trailingNewline: true, durable: true });
      } catch (error) {
        assertMutationCurrent();
        const code = removalErrnoCode(error);
        if (!code || !DEFERRED_RETIREMENT_ERRORS.has(code)) {
          throw error;
        }
        const observed = await target.readJson(MANIFEST, { symlinks: "reject" });
        assertMutationCurrent();
        assertDirectoryIdentitySync(
          request.target.directory + path.sep + ".",
          request.target.identity,
        );
        if (!isDeepStrictEqual(observed, checkpoint) && !isDeepStrictEqual(observed, next)) {
          throw error;
        }
        return { retirementDeferred: code };
      }
      break;
    }
    case "remove":
      await removeSyncedSkillPath(target, request.relativePath, assertCurrent);
      break;
    case "copy":
      await copySkillTree(
        request.source,
        request.destination,
        target,
        request.reconcile,
        assertCurrent,
      );
      break;
    case "copy-batch": {
      const failed: SkillsSyncCopyBatchFailure[] = [];
      const batchResult = await runTasksWithConcurrency({
        tasks: request.entries.map((entry, index) => async () => {
          try {
            await copySkillTree(
              entry.source,
              entry.destination,
              target,
              entry.reconcile,
              assertCurrent,
            );
          } catch (error) {
            assertCurrent();
            if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
              throw error;
            }
            failed.push({
              index,
              message: error instanceof Error ? error.message : JSON.stringify(error),
            });
          }
        }),
        limit: SKILLS_SYNC_COPY_CONCURRENCY,
        errorMode: "stop",
        throwOnError: false,
      });
      if (batchResult.hasError) {
        throw batchResult.firstError;
      }
      return { failed };
    }
    case "library":
      for (const file of request.files) {
        const filePath = path.join(request.destination, file.path);
        assertCurrent();
        phase("library_directory");
        await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
        assertCurrent();
        phase("library_copy");
        await target.create(
          `.${path.sep}${path.relative(request.target.directory, filePath)}`,
          Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8"),
          { mode: file.executable ? 0o500 : 0o400, durable: false },
        );
      }
      break;
    case "generation": {
      const mismatch = new Error("Staged sandbox skill does not match its admitted generation.");
      let stage: "unopened" | "active" | "removed" = "unopened";
      try {
        const { staging, create, publish, cleanup } = await createSandboxSkillStage(
          target,
          path.basename(request.destination),
          assertMutationCurrent,
        );
        stage = "active";
        await settleWithCleanup(
          (async () => {
            assertMutationCurrent();
            const entryLast = request.files.toSorted(
              (a, b) => Number(a.path === "SKILL.md") - Number(b.path === "SKILL.md"),
            );
            for (const file of entryLast) {
              assertMutationCurrent();
              await create(
                file.path,
                decodeSkillLibraryFile(file),
                file.executable ? 0o555 : 0o444,
              );
            }
            const copied = await readSkillBundleTree(path.join(request.target.directory, staging));
            assertMutationCurrent();
            if (prepareSkillBundle(copied).revision !== request.revision) {
              throw mismatch;
            }
            await publish();
            assertMutationCurrent();
          })(),
          async () => {
            await cleanup();
            stage = "removed";
          },
          "Sandbox skill publication and retirement both failed.",
        );
        return { generation: ok(undefined) };
      } catch (error) {
        assertMutationCurrent();
        assertDirectoryIdentitySync(
          request.target.directory + path.sep + ".",
          request.target.identity,
        );
        if (stage === "active") {
          throw error;
        }
        if (error === mismatch) {
          return { generation: err("content-mismatch") };
        }
        if (
          stage === "unopened" &&
          error instanceof FsSafeError &&
          error.code === "insecure-permissions"
        ) {
          return { generation: err("write-failed") };
        }
        if (
          collectNestedErrorCandidates(error).some((cause) =>
            GENERATION_FILE_ERRORS.some((code) => hasErrnoCode(cause, code)),
          )
        ) {
          return { generation: err("write-failed") };
        }
        throw error;
      }
    }
    case "manifest":
      await target.writeJson(MANIFEST, request.manifest, {
        trailingNewline: true,
        durable: request.durable ?? false,
      });
      break;
  }
  return undefined;
}

async function ensureSyncedSkillsDirectory(
  targetSkillsDir: string,
  assertCurrent?: () => void,
): Promise<void> {
  try {
    const stat = await fsp.lstat(targetSkillsDir);
    assertCurrent?.();
    if (stat.isDirectory()) {
      return;
    }
    await removePathWithinRoot({
      rootDir: path.dirname(targetSkillsDir),
      relativePath: path.basename(targetSkillsDir),
      recursive: true,
      symlinks: "unlink",
      assertBeforeMutation: assertCurrent,
    });
  } catch (error) {
    assertCurrent?.();
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
  }
  assertCurrent?.();
  await fsp.mkdir(targetSkillsDir, { recursive: true });
}

function isBusyRemovalError(error: unknown): boolean {
  const code = removalErrnoCode(error);
  return code === "EBUSY" || code === "ENOTEMPTY";
}

async function matchesSyncedSkillHost(folder: string, copy: SyncedGuestCopy) {
  if ((await readSyncedSkillHost(folder)) !== copy.host) {
    return false;
  }
  try {
    return prepareSkillBundle(await readSkillBundleTree(folder)).revision === copy.revision;
  } catch (error) {
    if (error instanceof SkillLibraryError && error.code === "INVALID_BUNDLE") {
      return false;
    }
    throw error;
  }
}

export async function readSyncedSkillHost(folder: string) {
  const stat = await fsp.lstat(folder, { bigint: true }).catch(ignoreMissingPath);
  return stat?.isDirectory() ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : undefined;
}

async function removeSyncedSkillPath(
  target: Root,
  relativePath: string,
  assertCurrent?: () => void,
) {
  const stat = await fsp.lstat(path.join(target.rootDir, relativePath)).catch(ignoreMissingPath);
  assertCurrent?.();
  if (!stat) {
    return;
  }
  if (stat.isDirectory()) {
    await ensureWritableSkillDirectories(target, relativePath, assertCurrent);
  }
  const isPlaceholder = stat.isFile() && NFS_PLACEHOLDER.test(path.basename(relativePath));
  try {
    await retryAsync(
      () =>
        removePathWithinRoot({
          rootDir: target.rootDir,
          relativePath,
          recursive: true,
          symlinks: "unlink",
          assertBeforeMutation: assertCurrent,
        }),
      {
        attempts: isPlaceholder ? 1 : 5,
        minDelayMs: 50,
        maxDelayMs: 200,
        shouldRetry: isBusyRemovalError,
      },
    );
  } catch (error) {
    // Its content is already deleted, and the NFS client removes the name itself.
    if (!isPlaceholder || !isBusyRemovalError(error)) {
      throw error;
    }
  }
  assertCurrent?.();
}

async function copySkillTree(
  source: string,
  destination: string,
  target: Root,
  reconcile: boolean,
  assertCurrent?: () => void,
): Promise<void> {
  if (!shouldSyncSkillPath(source)) {
    return;
  }
  const stat = await fsp.lstat(source);
  const relativePath = path.relative(target.rootDir, destination);
  let destinationStat: fs.Stats | undefined;
  if (reconcile) {
    try {
      destinationStat = await fsp.lstat(destination);
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        throw error;
      }
    }
  }
  if (
    stat.isFile() &&
    destinationStat?.isFile() &&
    stat.size === destinationStat.size &&
    stat.mode === destinationStat.mode
  ) {
    const sourceContent = await sha256File(source, { maxBytes: stat.size });
    const destinationContent = await sha256File(destination, { maxBytes: destinationStat.size });
    if (sourceContent.digest === destinationContent.digest) {
      return;
    }
  }
  if (destinationStat && !(stat.isDirectory() && destinationStat.isDirectory())) {
    await removeSyncedSkillPath(target, relativePath, assertCurrent);
    destinationStat = undefined;
  }
  if (stat.isDirectory()) {
    if (!destinationStat) {
      assertCurrent?.();
      await fsp.mkdir(destination, { mode: stat.mode | 0o700 });
    }
    if (!destinationStat || destinationStat.mode !== (stat.mode | 0o700)) {
      await ensureWritableSkillDirectories(target, relativePath, assertCurrent, stat.mode);
    }
    const children = await fsp.readdir(source);
    if (destinationStat) {
      const expected = new Set(
        children.filter((name) => shouldSyncSkillPath(path.join(source, name))),
      );
      const existing = await fsp.readdir(destination);
      for (const name of existing) {
        if (!expected.has(name)) {
          await removeSyncedSkillPath(target, path.join(relativePath, name), assertCurrent);
        }
      }
    }
    for (const name of children) {
      await copySkillTree(
        path.join(source, name),
        path.join(destination, name),
        target,
        reconcile,
        assertCurrent,
      );
    }
  } else if (stat.isSymbolicLink()) {
    const link = await fsp.readlink(source);
    const targetStat =
      process.platform === "win32" ? await fsp.stat(source).catch(() => undefined) : undefined;
    assertCurrent?.();
    await fsp.symlink(
      path.resolve(path.dirname(source), link),
      destination,
      targetStat?.isDirectory() ? "dir" : "file",
    );
  } else {
    await target.copyIn(`.${path.sep}${relativePath}`, source, {
      preserveSourceMode: true,
      sourceHardlinks: "allow",
      durable: false,
    });
  }
}
