import { WORKSPACE_PROJECT_ID_PREFIX } from "../../projects/workspace-project-id.js";
import type { InternalSessionEntry } from "./types.js";

/** A project checkout this conversation may leave for another project's. */
export function isSwitchableProjectSession(
  entry: Partial<InternalSessionEntry>,
): entry is Partial<InternalSessionEntry> & {
  worktree: NonNullable<InternalSessionEntry["worktree"]>;
  projectId: string;
} {
  return Boolean(
    entry.worktree &&
    entry.projectId &&
    !entry.projectId.startsWith(WORKSPACE_PROJECT_ID_PREFIX) &&
    !entry.spawnedBy &&
    !entry.repositoryWorkspaceId &&
    !entry.deviceFolder &&
    !entry.execNode &&
    !entry.pendingWorktree &&
    !entry.pendingProjectGitUrl,
  );
}

export function isUnboundProjectSession(
  entry: Partial<InternalSessionEntry>,
  agentId: string,
  workspaceDir: string,
): boolean {
  return !(
    entry.worktree ||
    entry.repositoryWorkspaceId ||
    (entry.projectId && entry.projectId !== `${WORKSPACE_PROJECT_ID_PREFIX}${agentId}`) ||
    entry.deviceFolder ||
    entry.execNode ||
    entry.pendingWorktree ||
    entry.pendingProjectGitUrl ||
    (entry.sessionRoot !== undefined && entry.sessionRoot !== workspaceDir)
  );
}
