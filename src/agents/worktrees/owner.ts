import type {
  CreateManagedWorktreeParams,
  ManagedWorktreeCreationTarget,
  ManagedWorktreeRecord,
} from "./types.js";

/** Admit the resolved destination before creation, restoration, or reuse hands it out. */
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
  repoRoot: string,
): void {
  if (record.repoRoot !== repoRoot) {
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
