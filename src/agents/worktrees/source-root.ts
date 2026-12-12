import type { ManagedWorktreeRecord } from "./types.js";

export class WorktreeSourceCaptureRequiredError extends Error {
  override name = "WorktreeSourceCaptureRequiredError";
}

export function worktreeSourceStoragePath(
  record: Pick<ManagedWorktreeRecord, "repoRoot" | "source">,
): string {
  return record.source?.storagePath ?? record.repoRoot;
}

export function worktreeGitRoot(
  record: Pick<ManagedWorktreeRecord, "repoRoot" | "source"> &
    Partial<Pick<ManagedWorktreeRecord, "ownerKind">>,
): string {
  if (record.ownerKind !== undefined && (!record.source || record.source.exposedAt !== undefined)) {
    throw new WorktreeSourceCaptureRequiredError(
      "The managed Git source needs sandbox capture. Retry through its owning session or project; existing files are preserved.",
    );
  }
  return worktreeSourceStoragePath(record);
}

export function publicManagedWorktreeRecord({ source: _source, ...record }: ManagedWorktreeRecord) {
  return record;
}
