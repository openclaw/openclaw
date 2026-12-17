import fs from "node:fs";
import path from "node:path";
import { readGitMetadataDirectories } from "../../infra/git-root.js";
import { withLocalOnlyGit } from "../../infra/git-transport-policy.js";
import type {
  CreateManagedWorktreeParams,
  ManagedWorktreeCreationTarget,
  ManagedWorktreeRecord,
} from "./types.js";

export const CLI_NATIVE_WORKTREE_OWNER_PREFIX = "cli-native:";

export function captureNativeWorktreeCheckoutIdentity(
  checkout: string,
  commonDir: string,
): () => boolean {
  const metadata = readGitMetadataDirectories(checkout);
  if (!metadata || metadata.physicalRoot !== checkout || metadata.commonDir !== commonDir) {
    throw new Error("The worktree’s repository changed. Start a new child task.");
  }
  const paths = [metadata.physicalRoot, metadata.gitDir, metadata.commonDir];
  const identities = paths.map((target) => fs.statSync(target, { bigint: true }));
  const links = [
    path.join(checkout, ".git"),
    path.join(metadata.gitDir, "commondir"),
    path.join(metadata.gitDir, "gitdir"),
  ];
  const linkIdentities = links.map((target) => fs.lstatSync(target, { bigint: true }));
  let current = true;
  return () => {
    if (!current) {
      return false;
    }
    const actual = readGitMetadataDirectories(checkout);
    current =
      actual?.physicalRoot === metadata.physicalRoot &&
      actual.gitDir === metadata.gitDir &&
      actual.commonDir === metadata.commonDir &&
      paths.every((target, index) => {
        try {
          const stat = fs.statSync(target, { bigint: true });
          return (
            stat.isDirectory() &&
            stat.dev === identities[index]!.dev &&
            stat.ino === identities[index]!.ino
          );
        } catch {
          return false;
        }
      }) &&
      links.every((target, index) => {
        try {
          const stat = fs.lstatSync(target, { bigint: true });
          const original = linkIdentities[index]!;
          return (
            stat.isFile() &&
            stat.dev === original.dev &&
            stat.ino === original.ino &&
            stat.birthtimeNs === original.birthtimeNs &&
            stat.ctimeNs === original.ctimeNs &&
            stat.mtimeNs === original.mtimeNs &&
            stat.size === original.size
          );
        } catch {
          return false;
        }
      });
    return current;
  };
}

export function isCliNativeWorktreeOwner(
  owner: Pick<CreateManagedWorktreeParams, "ownerKind" | "ownerId">,
): boolean {
  return (
    (owner.ownerKind ?? "manual") === "manual" &&
    owner.ownerId?.startsWith(CLI_NATIVE_WORKTREE_OWNER_PREFIX) === true
  );
}

export function withManagedWorktreeOwnerGit<T>(
  owner: Pick<CreateManagedWorktreeParams, "ownerKind" | "ownerId">,
  run: () => T,
): T {
  return isCliNativeWorktreeOwner(owner) ? withLocalOnlyGit(run) : run();
}

export async function admitWorktreeCreation(
  params: Pick<CreateManagedWorktreeParams, "admitCreation" | "signal" | "commitGuard">,
  target: ManagedWorktreeCreationTarget,
): Promise<void> {
  if (!params.admitCreation) {
    return;
  }
  params.signal?.throwIfAborted();
  params.commitGuard?.();
  await params.admitCreation({
    repoRoot: target.repoRoot,
    path: target.path,
    name: target.name,
    branch: target.branch,
    ownerKind: target.ownerKind,
    ...(target.ownerId ? { ownerId: target.ownerId } : {}),
  });
  params.signal?.throwIfAborted();
  params.commitGuard?.();
}

export function assertOwnerWorktreeReuse(
  record: ManagedWorktreeRecord,
  params: Pick<CreateManagedWorktreeParams, "ownerKind" | "ownerId" | "baseRef">,
  repoRoots: readonly string[],
): void {
  if (!repoRoots.includes(record.repoRoot)) {
    throw new Error(
      `worktree owner ${params.ownerKind ?? "manual"} ${params.ownerId} is already bound to another repository`,
    );
  }
  if (record.ownerKind === "workboard" && params.baseRef && params.baseRef !== record.baseRef) {
    throw new Error(
      `worktree ${record.name} already uses base ref ${record.baseRef}; requested ${params.baseRef}. Existing checkout preserved; use a new owner and name for a different base.`,
    );
  }
}

export function worktreeOwnerMatches(
  record: ManagedWorktreeRecord,
  params: Pick<CreateManagedWorktreeParams, "ownerKind" | "ownerId">,
): boolean {
  return record.ownerKind === (params.ownerKind ?? "manual") && record.ownerId === params.ownerId;
}
