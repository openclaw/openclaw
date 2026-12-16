import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";

export const STATE_CONTENTION_SUMMARY =
  "Your request was interrupted while the server was busy. Check its status before trying again.";

export const STATE_CONTENTION_DIAGNOSTIC =
  "SQLite transaction admission remained busy. Execution may have occurred; check the recorded outcome before resending.";

export function renderManagedWorktreeFailureCopy(diagnostic: string): string | undefined {
  if (
    diagnostic === "Managed worktree binding changed." ||
    diagnostic === "Managed worktree binding source changed." ||
    diagnostic === "Worktree owner or binding changed; checkout preserved"
  ) {
    return "OpenClaw could not start this run because the managed worktree binding changed. Check the session's worktree before retrying.";
  }
  if (diagnostic.startsWith("managed worktree was removed: ")) {
    return "The managed worktree was removed before this run could start. Select an available worktree or create a new one.";
  }
  if (diagnostic.startsWith("managed worktree removal is in progress: ")) {
    return "The managed worktree is being removed. Wait for removal to finish, then select or create a worktree before retrying.";
  }
  if (diagnostic === "The worktree is in use; wait for its current run or publication to finish.") {
    return "The managed worktree is in use. Wait for its current run or publication to finish, then try again.";
  }
  if (
    diagnostic.startsWith(
      "managed worktree is unusable because its Git removal guard could not be acquired: ",
    )
  ) {
    return "OpenClaw could not lock the managed worktree. Repair its Git metadata or create a new worktree before retrying.";
  }
  return undefined;
}

/** Presentation is not replay authority. Only the direct typed failure is classified. */
export function resolveStateContentionPresentation(error: unknown) {
  return isSqliteLockError(error)
    ? {
        errorKind: "state_contention" as const,
        errorMessage: `${STATE_CONTENTION_SUMMARY}\n\n${STATE_CONTENTION_DIAGNOSTIC}`,
      }
    : undefined;
}
