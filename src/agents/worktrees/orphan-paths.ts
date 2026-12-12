import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isMissingPathError } from "../../infra/errors.js";
import { isPathInside } from "../../infra/path-guards.js";
import { hasMissingManagedWorktreeGitdir } from "./checkout-inspection.js";
import { listGitWorktrees } from "./git.js";
import { isWorktreePermissionError } from "./removal-errors.js";
import { worktreeGitRoot } from "./source-root.js";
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

export async function canonicalPathKey(target: string): Promise<string> {
  const canonical = await fs.realpath(target);
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export async function resolveManagedWorktreePathKeys(
  records: readonly ManagedWorktreeRecord[],
): Promise<Set<string> | undefined> {
  const managedPaths = new Set<string>();
  for (const record of records) {
    try {
      managedPaths.add(await canonicalPathKey(record.path));
    } catch (error) {
      if (isWorktreePermissionError(error)) {
        // Unresolved registered paths cannot authorize deletion of possible aliases.
        return undefined;
      }
      if (!isMissingPathError(error)) {
        throw error;
      }
    }
  }
  return managedPaths;
}

export async function hasOrphanPathProtection(
  target: string,
  managedPaths: ReadonlySet<string>,
  customRoots: ReadonlySet<string>,
): Promise<boolean> {
  // Exact retirement owns this namespace through its retained snapshot. An
  // interrupted native operation can leave it without a .git marker.
  if (/^\.openclaw-retiring-[a-f0-9-]{36}$/u.test(path.basename(target))) {
    return true;
  }
  const targetKey = await canonicalPathKey(target);
  return (
    managedPaths.has(targetKey) ||
    [...customRoots].some((root) => isPathInside(root, targetKey) || isPathInside(targetKey, root))
  );
}

export async function isUnregisteredRetiredCheckout(
  target: string,
  record: ManagedWorktreeRecord,
  options: Parameters<typeof listGitWorktrees>[1],
): Promise<boolean> {
  const key = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
  const parent = path.dirname(target);
  if (
    (await canonicalPathKey(path.dirname(record.path))) !== parent ||
    !(await hasMissingManagedWorktreeGitdir(record, target))
  ) {
    return false;
  }
  const inventory = await listGitWorktrees(worktreeGitRoot(record), options);
  const names = new Set([key(path.basename(record.path)), key(path.basename(target))]);
  for (const entry of inventory) {
    const checkout = path.resolve(entry.path);
    if (!names.has(key(path.basename(checkout)))) {
      continue;
    }
    const directory = await canonicalPathKey(path.dirname(checkout)).catch((error: unknown) => {
      if (!isMissingPathError(error)) {
        throw error;
      }
      return undefined;
    });
    if (directory === parent) {
      return false;
    }
  }
  return inventory.length > 0;
}
