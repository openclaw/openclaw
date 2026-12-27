import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { hasErrnoCode } from "../../infra/errno.js";
import { isMissingPathError } from "../../infra/errors.js";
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

const EXACT_RETIREMENT = /^\.openclaw-retiring-[a-f0-9-]{36}$/u;

export async function inspectOrphanedCheckout(
  record: ManagedWorktreeRecord,
  env: NodeJS.ProcessEnv,
  configuredRoot?: string,
) {
  const parent = path.dirname(record.path);
  const root = worktreePathKey(path.dirname(parent));
  const unavailable =
    "Managed checkout path unavailable. Reconnect the original storage or restore its worktreeRoot before retrying; checkout and record preserved.";
  try {
    if (
      (root !== (await defaultWorktreeRootKey(env)) &&
        (!configuredRoot || root !== (await existingCanonicalPathKey(configuredRoot)))) ||
      path.basename(parent) !== record.repoFingerprint ||
      (await canonicalPathKey(parent)) !== worktreePathKey(parent)
    ) {
      throw new Error(unavailable);
    }
    const source = await fs.lstat(record.path, { bigint: true }).catch((error: unknown) => {
      if (!hasErrnoCode(error, "ENOENT")) {
        throw error;
      }
      return undefined;
    });
    const exact = record.snapshotRef?.startsWith("refs/openclaw/snapshots/exact-");
    if (
      (!source || exact) &&
      ((await fs.readdir(parent)).some((name) => EXACT_RETIREMENT.test(name)) || (!source && exact))
    ) {
      throw new Error(
        "Possible interrupted exact-state retirement; checkout and recovery record preserved. Restore the original repository and use worktrees restore --recover-exact-state with the original request.",
      );
    }
    if (
      source &&
      (!source.isDirectory() ||
        (await canonicalPathKey(record.path)) !== worktreePathKey(record.path))
    ) {
      throw new Error("Managed checkout path changed; checkout preserved.");
    }
    return source;
  } catch (error) {
    if (isMissingPathError(error) || isWorktreePermissionError(error)) {
      throw new Error(unavailable, { cause: error });
    }
    throw error;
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
    if (EXACT_RETIREMENT.test(path.basename(target))) {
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
