import { isSameSessionOccurrence } from "./session-archive-undo.js";
import type { SessionEntry } from "./types.js";

/** View precondition: row facts read for one entry stay valid for the same occurrence and owner. */
export function hasSameSessionRowFactsOwner(read: SessionEntry, live: SessionEntry): boolean {
  return (
    isSameSessionOccurrence(read, live) &&
    read.sessionStartedAt === live.sessionStartedAt &&
    read.agentHarnessId === live.agentHarnessId &&
    read.modelSelectionLocked === live.modelSelectionLocked &&
    read.pluginOwnerId === live.pluginOwnerId &&
    read.previousSessionId === live.previousSessionId &&
    read.worktree?.id === live.worktree?.id &&
    read.repositoryWorkspaceId === live.repositoryWorkspaceId
  );
}
