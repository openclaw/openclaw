import { validateName } from "../worktrees/name.js";
import { readToolStringParam, ToolInputError } from "./common.js";
import type { VisibleSessionSpawnParams } from "./sessions-spawn-options.js";

export function resolveVisibleSpawnCheckout(
  { raw, runtime }: Pick<VisibleSessionSpawnParams, "raw" | "runtime">,
  worktree: boolean,
  remote: boolean,
) {
  // Hidden native checkout selectors only apply when worktree is explicitly enabled.
  const checkoutParams = worktree || raw.visible === true || runtime === "acp" ? raw : {};
  const worktreeName = readToolStringParam(checkoutParams, "worktreeName", {
    trim: false,
    allowEmpty: true,
  });
  if (worktreeName !== undefined) {
    try {
      validateName(worktreeName);
    } catch (error) {
      throw new ToolInputError(error instanceof Error ? error.message : String(error));
    }
  }
  const worktreeBaseRef = readToolStringParam(checkoutParams, "worktreeBaseRef");
  const projectId = readToolStringParam(checkoutParams, "projectId");
  const projectGitUrl = readToolStringParam(raw, "projectGitUrl");
  // projectGitUrl prepares a Gateway clone for an immediate first turn. A remote
  // worker checks the repository out itself after dispatch, the same idle
  // `repository` contract New session uses; the task is sent once placement is active.
  const remoteRepository =
    remote && projectGitUrl
      ? { url: projectGitUrl, ...(worktreeBaseRef ? { ref: worktreeBaseRef } : {}) }
      : undefined;
  if (remoteRepository && worktreeName !== undefined) {
    throw new ToolInputError(
      "worktreeName is unavailable when placement checks out projectGitUrl on a remote worker. Omit worktreeName; use worktreeBaseRef to choose the branch, tag, or commit.",
    );
  }
  const createCheckout = remoteRepository
    ? { repository: remoteRepository }
    : {
        ...(projectGitUrl ? { projectGitUrl } : {}),
        ...(worktree ? { worktree: true as const } : {}),
        ...(worktreeName ? { worktreeName } : {}),
        ...(worktreeBaseRef ? { worktreeBaseRef } : {}),
      };
  return { projectId, projectGitUrl, worktreeName, worktreeBaseRef, createCheckout };
}
