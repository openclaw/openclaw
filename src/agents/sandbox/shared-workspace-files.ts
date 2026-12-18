import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { root } from "@openclaw/fs-safe/root";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { withFileLock } from "../../infra/file-lock.js";
import { resolveUserPath } from "../../infra/home-dir.js";
import { isPathInside } from "../../infra/path-guards.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { listAgentIds, resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import {
  LEGACY_WORKSPACE_STATE_CURRENT_FILENAME,
  WORKSPACE_DOCTOR_CLAIM_SUFFIX,
} from "../workspace-legacy-state.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { resolveSandboxHostPathViaExistingAncestor } from "./host-paths.js";
import {
  readBrowserRegistry,
  readRegistry,
  readSharedWorkspaceFilesMigration,
  sharedWorkspaceFilesMigrated,
  writeSharedWorkspaceFilesMigration,
} from "./registry.js";
import { captureSharedWorkspaceProgress } from "./shared-workspace-progress.js";

const log = createSubsystemLogger("sandbox");
const managedLeaf = /^(?:workspace-[a-f0-9]{32}|[a-z0-9._-]{1,32}-[a-f0-9]{8})$/iu;

function isRetainedEntryError(error: unknown): boolean {
  return ["already-exists", "EEXIST", "hardlink", "EXDEV", "EBUSY"].some((code) =>
    hasErrnoCode(error, code),
  );
}

function migrationKey(rootDir: string, workspaceDir: string): string {
  return (
    "sandbox-shared-files-v1:" +
    createHash("sha256")
      .update(JSON.stringify([rootDir, workspaceDir]))
      .digest("hex")
  );
}

function retainedCheckoutWarning(rootDir: string, workspaceDir: string): string {
  return `Shared workspace files remain in configured agent checkout ${rootDir}. Recover any files needed by shared sandboxes into ${workspaceDir}; the checkout was not moved.`;
}

export async function sharedWorkspaceFilesReady(params: {
  rootDir: string;
  workspaceDir: string;
}): Promise<boolean> {
  return sharedWorkspaceFilesMigrated(
    migrationKey(
      resolveSandboxHostPathViaExistingAncestor(params.rootDir),
      resolveSandboxHostPathViaExistingAncestor(params.workspaceDir),
    ),
  );
}

function fileRecoveryWarning(migration: {
  rootDir: string;
  workspaceDir: string;
  skipped: string[];
}): string | undefined {
  if (!migration.skipped.length) {
    return undefined;
  }
  return migration.skipped.includes(".")
    ? retainedCheckoutWarning(migration.rootDir, migration.workspaceDir)
    : `Shared workspace preparation retained ${migration.skipped.length} entries in ${migration.rootDir}: ${migration.skipped.slice(0, 10).join(", ")}${migration.skipped.length > 10 ? ", …" : ""}. Recover any files you need into ${migration.workspaceDir}; the originals remain available.`;
}

export async function sharedWorkspaceFilesRecoveryWarning(params: {
  rootDir: string;
  workspaceDir: string;
}): Promise<string | undefined> {
  const migration = await readSharedWorkspaceFilesMigration(
    migrationKey(
      resolveSandboxHostPathViaExistingAncestor(params.rootDir),
      resolveSandboxHostPathViaExistingAncestor(params.workspaceDir),
    ),
  );
  return migration && migration.phase !== "pending" ? fileRecoveryWarning(migration) : undefined;
}

export async function prepareSharedWorkspaceFilesProtection(params: {
  rootDir: string;
  workspaceDir: string;
  canonicalProtectedPaths: string[];
  guard?: WorkspaceStateGuard;
  assertCurrent?: () => void;
}): Promise<(() => Promise<void>) | undefined> {
  params.assertCurrent?.();
  const rootDir = resolveSandboxHostPathViaExistingAncestor(params.rootDir);
  const workspaceDir = resolveSandboxHostPathViaExistingAncestor(params.workspaceDir);
  const key = migrationKey(rootDir, workspaceDir);
  const prior = await readSharedWorkspaceFilesMigration(key);
  params.assertCurrent?.();
  if (prior && prior.phase !== "pending") {
    return undefined;
  }
  const protectedPaths = params.canonicalProtectedPaths.filter(
    (value) => value !== rootDir && isPathInside(rootDir, value),
  );
  if (protectedPaths.every((value) => prior?.protectedPaths?.includes(value))) {
    return undefined;
  }
  return async () => {
    params.assertCurrent?.();
    await writeSharedWorkspaceFilesMigration(
      { key, phase: "pending", rootDir, workspaceDir, protectedPaths, skipped: [] },
      params.guard,
    );
  };
}

export async function migrateSharedWorkspaceFiles(params: {
  rootDir: string;
  workspaceDir: string;
  config?: OpenClawConfig;
  protectedPaths?: string[];
  guard?: WorkspaceStateGuard;
  assertCurrent?: () => void;
  signal?: AbortSignal;
}): Promise<{ recovery?: string } | undefined> {
  const context = captureOpenClawStateWorkerContext();
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent?.();
    params.guard?.assertHost?.();
    context.admission.assertCurrent();
  };
  const source = await root(params.rootDir, {
    symlinks: "reject",
    assertBeforeMutation: assertCurrent,
  });
  const destination = await root(params.workspaceDir, {
    mutationSymlinks: "reject",
    maxBytes: Number.MAX_SAFE_INTEGER,
    assertBeforeMutation: assertCurrent,
    allowDrvfsRenameRecovery: true,
  });
  if (
    source.rootReal === destination.rootReal ||
    !isPathInside(source.rootReal, destination.rootReal)
  ) {
    throw new Error("Shared workspace destination must be inside its managed root");
  }
  const destinationRelative = path.relative(source.rootReal, destination.rootReal);
  const key = migrationKey(source.rootReal, destination.rootReal);
  if (await sharedWorkspaceFilesMigrated(key)) {
    return undefined;
  }
  return await withFileLock(
    `${context.admission.databasePath}.${key.replace(":", "-")}`,
    {
      retries: { retries: 9000, factor: 1, minTimeout: 100, maxTimeout: 100 },
      stale: 0,
      staleRecovery: "remove-if-definitely-stale",
    },
    async () => {
      assertCurrent();
      if (await sharedWorkspaceFilesMigrated(key)) {
        return undefined;
      }
      const config = params.config ?? (await captureRuntimeConfigAsyncReader({ assertCurrent })());
      const sourceRoot = resolveSandboxHostPathViaExistingAncestor(source.rootReal);
      if (
        listAgentIds(config).some(
          (agentId) =>
            resolveSandboxHostPathViaExistingAncestor(resolveAgentWorkspaceDir(config, agentId)) ===
            sourceRoot,
        )
      ) {
        assertCurrent();
        await writeSharedWorkspaceFilesMigration(
          {
            key,
            phase: "completed",
            rootDir: source.rootReal,
            workspaceDir: destination.rootReal,
            skipped: ["."],
          },
          params.guard,
        );
        const recovery = retainedCheckoutWarning(source.rootReal, destination.rootReal);
        log.warn(recovery);
        return { recovery };
      }
      const [containers, browsers, prior] = await Promise.all([
        readRegistry(),
        readBrowserRegistry(),
        readSharedWorkspaceFilesMigration(key),
      ]);
      const protectedPaths = [
        destination.rootReal,
        ...(prior?.protectedPaths ?? []),
        ...(params.protectedPaths ?? []),
        ...containers.entries.map((entry) => entry.workspaceDir),
        ...browsers.entries.map((entry) => entry.workspaceDir),
        ...listAgentIds(config).flatMap((agentId) => [
          resolveAgentWorkspaceDir(config, agentId),
          resolveUserPath(resolveSandboxConfigForAgent(config, agentId).workspaceRoot),
        ]),
      ]
        .filter((value): value is string => Boolean(value))
        .map(resolveSandboxHostPathViaExistingAncestor)
        .filter((value) => value !== source.rootReal && isPathInside(source.rootReal, value));
      const protectedEntry = (relative: string) =>
        relative === LEGACY_WORKSPACE_STATE_CURRENT_FILENAME ||
        relative === LEGACY_WORKSPACE_STATE_CURRENT_FILENAME + WORKSPACE_DOCTOR_CLAIM_SUFFIX ||
        protectedPaths.some((protectedPath) =>
          isPathInside(protectedPath, path.resolve(source.rootReal, relative)),
        );
      const managedName = (relative: string, file = false) =>
        relative
          .split(path.sep)
          .slice(0, file ? -1 : undefined)
          .some((part) => managedLeaf.test(part));
      const excluded = (relative: string) => protectedEntry(relative) || managedName(relative);
      const skipped: string[] = [];
      const blocked: string[] = [];
      const links: Array<{ relative: string; target: string; relativeTarget: string }> = [];
      let linkDirectory: string | undefined;
      let finish:
        | Awaited<ReturnType<ReturnType<typeof captureSharedWorkspaceProgress>["begin"]>>
        | undefined;
      let failure: unknown;
      const start = async () => {
        if (finish) {
          return;
        }
        assertCurrent();
        await writeSharedWorkspaceFilesMigration(
          {
            key,
            phase: "pending",
            rootDir: source.rootReal,
            workspaceDir: destination.rootReal,
            protectedPaths,
            skipped: [],
          },
          params.guard,
        );
        finish = await captureSharedWorkspaceProgress().begin(
          sourceRoot,
          "Moving shared workspace files",
        );
        assertCurrent();
      };
      try {
        for await (const entry of source.walk(".", {
          symlinkPolicy: "include",
          signal: params.signal,
          onDirectoryError: "throw",
          limitBehavior: "throw",
          entryFilter: (candidate) => {
            const relative = candidate.relativePath;
            if (
              protectedEntry(relative) ||
              blocked.some((parent) => isPathInside(parent, relative))
            ) {
              return "skip-subtree";
            }
            if (managedName(relative, candidate.kind === "file")) {
              skipped.push(relative);
              return "skip-subtree";
            }
            return "include";
          },
        })) {
          assertCurrent();
          const relative = entry.relativePath;
          if (entry.kind === "directory-error") {
            throw entry.error;
          }
          if (entry.kind === "truncated") {
            throw new Error("Shared workspace migration inventory was truncated");
          }
          if (entry.kind === "other") {
            skipped.push(relative);
            continue;
          }
          try {
            if (entry.kind === "directory") {
              const existing = await fs
                .lstat(path.join(destination.rootReal, relative))
                .catch((error: unknown) => {
                  if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "not-found")) {
                    return undefined;
                  }
                  throw error;
                });
              if (existing && !existing.isDirectory()) {
                blocked.push(relative);
                skipped.push(relative);
                continue;
              }
              await start();
              await destination.mkdir(relative);
            } else if (entry.kind === "file") {
              await start();
              await source.move(relative, path.join(destinationRelative, relative), {
                overwrite: false,
                mutationSymlinks: "reject",
              });
            } else {
              const target = await fs.readlink(path.join(source.rootReal, relative));
              const relativeTarget = path.normalize(path.join(path.dirname(relative), target));
              const resolvedTarget = resolveSandboxHostPathViaExistingAncestor(
                path.resolve(destination.rootReal, relativeTarget),
              );
              if (
                path.isAbsolute(target) ||
                target.split(/[\\/]/u).includes("..") ||
                !isPathInside(destination.rootReal, resolvedTarget) ||
                excluded(relativeTarget)
              ) {
                skipped.push(relative);
                continue;
              }
              links.push({ relative, target, relativeTarget });
            }
          } catch (error) {
            if (isRetainedEntryError(error)) {
              skipped.push(relative);
              continue;
            }
            throw error;
          }
        }
        for (const { relative, target, relativeTarget } of links) {
          assertCurrent();
          const originalTarget = await fs
            .lstat(path.join(source.rootReal, relativeTarget))
            .catch((error: unknown) => {
              if (hasErrnoCode(error, "ENOENT")) {
                return undefined;
              }
              throw error;
            });
          const publishedTarget = originalTarget
            ? undefined
            : await fs
                .lstat(path.join(destination.rootReal, relativeTarget))
                .catch((error: unknown) => {
                  if (hasErrnoCode(error, "ENOENT")) {
                    return undefined;
                  }
                  throw error;
                });
          if (originalTarget || !publishedTarget?.isFile()) {
            skipped.push(relative);
            continue;
          }
          linkDirectory ??= await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-workspace-link-"));
          await start();
          const link = path.join(linkDirectory, "source");
          await fs.symlink(target, link);
          try {
            await destination.copyIn(relative, link, {
              overwrite: false,
              sourceSymlinks: "copy-link",
              signal: params.signal,
            });
            await source.remove(relative, { signal: params.signal });
          } catch (error) {
            if (!isRetainedEntryError(error)) {
              throw error;
            }
            skipped.push(relative);
          } finally {
            await fs.unlink(link);
          }
        }
        assertCurrent();
        await writeSharedWorkspaceFilesMigration(
          {
            key,
            phase: "completed",
            rootDir: source.rootReal,
            workspaceDir: destination.rootReal,
            skipped,
          },
          params.guard,
        );
        if (skipped.length) {
          log.warn(
            `Shared workspace migration retained ${skipped.length} entries in ${source.rootReal}; the originals remain available`,
          );
        }
        return {
          recovery: fileRecoveryWarning({
            rootDir: source.rootReal,
            workspaceDir: destination.rootReal,
            skipped,
          }),
        };
      } catch (error) {
        failure = params.signal?.aborted ? undefined : error;
        throw error;
      } finally {
        await finish?.({ error: failure });
        if (linkDirectory) {
          await fs.rm(linkDirectory, { recursive: true, force: true });
        }
      }
    },
  );
}
