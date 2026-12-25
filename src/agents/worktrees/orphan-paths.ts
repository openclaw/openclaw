import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { hasErrnoCode, isMissingPathError } from "../../infra/errors.js";
import { sameFsObject } from "../../infra/path-case.js";
import { isPathInside } from "../../infra/path-guards.js";
import { hasMissingManagedWorktreeGitdir } from "./checkout-inspection.js";
import { listGitWorktrees, worktreePathExists } from "./git.js";
import { isWorktreePermissionError } from "./removal-errors.js";
import { resolveRegisteredRepository } from "./repository-paths.js";
import { resolveManagedWorktreeRoot } from "./storage-root.js";
import type { ManagedWorktreeRecord } from "./types.js";

const REMOVING_PREFIX = ".openclaw-removing-";

export function retiredCheckoutName(id: string): string {
  const record = /^[a-zA-Z0-9_-]{1,128}$/u.test(id) ? `${id}.` : "";
  return `${REMOVING_PREFIX}${record}${randomUUID()}`;
}

export function retiredCheckoutRecordId(name: string): string | undefined {
  return name.startsWith(REMOVING_PREFIX)
    ? /^([a-zA-Z0-9_-]{1,128})\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.exec(
        name.slice(REMOVING_PREFIX.length),
      )?.[1]
    : undefined;
}

export function worktreePathKey(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export async function canonicalPathKey(target: string): Promise<string> {
  return worktreePathKey(await fs.realpath(target));
}

export function defaultWorktreeRootKey(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return existingCanonicalPathKey(resolveManagedWorktreeRoot(env));
}

export async function resolveWorktreeGcRoots(defaultPath: string, configuredPath?: string) {
  const errors = new Map<string, unknown>();
  const recordFailure = (root: string) => (error: unknown) => {
    if (!hasErrnoCode(error, "ENOENT")) {
      errors.set(root, error);
    }
    return undefined;
  };
  const resolve = (root: string) => canonicalPathKey(root).catch(recordFailure(root));
  const defaultRoot = await resolve(defaultPath);
  const customPath = configuredPath !== defaultPath ? configuredPath : undefined;
  let customRoot = customPath ? await resolve(customPath) : undefined;
  const customError = customPath ? errors.get(customPath) : undefined;
  if (customRoot === defaultRoot) {
    customRoot = undefined;
  } else if (defaultRoot && customRoot) {
    const identity = (root: string) => fs.stat(root, { bigint: true }).catch(recordFailure(root));
    const [original, configured] = await Promise.all([identity(defaultRoot), identity(customRoot)]);
    if (original && configured && original.ino !== 0n && sameFsObject(original, configured)) {
      customRoot = undefined;
    }
  }
  return {
    defaultRoot,
    customRoot,
    reportOnly: customError !== undefined && !isMissingPathError(customError),
    errors,
  };
}

async function existingCanonicalPathKey(target: string): Promise<string | undefined> {
  try {
    return await canonicalPathKey(target);
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
    return undefined;
  }
}

export function isOwnedScratchRepository(repoRoot: string): boolean {
  return `${repoRoot}${path.sep}`.includes(`${path.sep}.openclaw${path.sep}tmp${path.sep}`);
}

export function createOrphanPathProtection(
  env: NodeJS.ProcessEnv,
  defaultRoot: string | undefined,
  configuredRoot?: string,
) {
  const defaultPath = worktreePathKey(resolveManagedWorktreeRoot(env));
  const storageRoots = new Set([defaultPath]);
  if (defaultRoot) {
    storageRoots.add(defaultRoot);
  }
  if (configuredRoot) {
    storageRoots.add(worktreePathKey(configuredRoot));
  }
  const managedPaths = new Set<string>();
  const customRoots = new Set<string>();
  let observed = new Map<string, ManagedWorktreeRecord>();

  async function refresh(
    records: readonly ManagedWorktreeRecord[],
    pending: readonly ManagedWorktreeRecord[],
  ) {
    const next = new Map<string, ManagedWorktreeRecord>();
    const roots = new Set([configuredRoot]);
    for (const record of [...records, ...pending]) {
      next.set(record.id, record);
      const previous = observed.get(record.id);
      if (
        previous?.path === record.path &&
        previous.createdAt === record.createdAt &&
        previous.removedAt === record.removedAt
      ) {
        continue;
      }
      managedPaths.add(worktreePathKey(record.path));
      roots.add(path.dirname(path.dirname(record.path)));
      try {
        managedPaths.add(await canonicalPathKey(record.path));
      } catch (error) {
        if (isWorktreePermissionError(error)) {
          return undefined;
        }
        if (!isMissingPathError(error)) {
          throw error;
        }
      }
    }
    for (const root of roots) {
      if (!root || worktreePathKey(root) === defaultPath) {
        continue;
      }
      const canonical = await existingCanonicalPathKey(root);
      if (canonical && canonical !== defaultRoot) {
        customRoots.add(canonical);
        storageRoots.add(canonical);
      }
    }
    observed = next;
    return next;
  }

  async function protects(target: string, customParent?: string): Promise<boolean> {
    if (/^\.openclaw-retiring-[a-f0-9-]{36}$/u.test(path.basename(target))) {
      return true;
    }
    const targetKey = await existingCanonicalPathKey(target);
    if (!targetKey || managedPaths.has(targetKey)) {
      return true;
    }
    if (customParent === target) {
      return false;
    }
    for (const root of customParent ? storageRoots : customRoots) {
      if (customParent && isPathInside(root, customParent)) {
        continue;
      }
      if (isPathInside(root, targetKey) || isPathInside(targetKey, root)) {
        return true;
      }
    }
    return false;
  }

  return { customRoots, refresh, protects };
}

export async function retiredCheckoutProtectionReason(
  target: string,
  record: ManagedWorktreeRecord,
  requireMarker: boolean,
  options: Parameters<typeof listGitWorktrees>[1],
): Promise<string | undefined> {
  const key = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
  const parent = path.dirname(target);
  if ((await canonicalPathKey(path.dirname(record.path))) !== parent) {
    return "Retired checkout parent changed; inspect the recorded checkout path before retrying";
  }
  if (requireMarker || (await worktreePathExists(path.join(target, ".git")))) {
    if (!(await hasMissingManagedWorktreeGitdir(record, target))) {
      return "Cannot verify the retired checkout Git marker; inspect its pointer and repository metadata before retrying";
    }
  } else {
    const repository = await resolveRegisteredRepository(record.repoRoot);
    if (
      repository.fingerprint !== record.repoFingerprint ||
      repository.repoRoot !== record.repoRoot
    ) {
      return "Retired checkout repository identity changed; inspect the repository path and origin before retrying";
    }
  }
  const inventory = await listGitWorktrees(record.repoRoot, options);
  const names = new Set([key(path.basename(record.path)), key(path.basename(target))]);
  for (const entry of inventory) {
    const checkout = path.resolve(entry.path);
    if (!names.has(key(path.basename(checkout)))) {
      continue;
    }
    const directory = await existingCanonicalPathKey(path.dirname(checkout));
    if (directory === parent) {
      return "Git still lists the original or retired checkout; inspect git worktree list before retrying";
    }
  }
  return inventory.length > 0
    ? undefined
    : "Git returned no worktrees; inspect the repository and its worktree registrations before retrying";
}
