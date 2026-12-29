import type { SessionEntryWithForkRequesterInput } from "./session-entry-lineage.js";
import { SESSION_ENTRY_PRIVATE_CLEAR_PATCH } from "./session-entry-projection.js";
import type { InternalSessionEntry, SessionEntry } from "./types.js";

function generationValidPrivateFieldsForSameSession(
  existingEntry: SessionEntryWithForkRequesterInput | undefined,
  nextSessionId: string | undefined,
  nextLifecycleRevision: string | undefined,
): Partial<InternalSessionEntry> | undefined {
  if (
    !existingEntry ||
    existingEntry.sessionId !== nextSessionId ||
    existingEntry.lifecycleRevision !== nextLifecycleRevision
  ) {
    return undefined;
  }
  const state: Partial<SessionEntryWithForkRequesterInput> = {
    ...(existingEntry.$subagentLaunchHistoryPruned
      ? { $subagentLaunchHistoryPruned: existingEntry.$subagentLaunchHistoryPruned }
      : {}),
    ...(existingEntry.$subagentTaskLaunches
      ? { $subagentTaskLaunches: existingEntry.$subagentTaskLaunches }
      : {}),
    ...(existingEntry.$subagentLaunchTurns
      ? { $subagentLaunchTurns: existingEntry.$subagentLaunchTurns }
      : {}),
    ...(existingEntry.forkRequesterUserEntryId
      ? { forkRequesterUserEntryId: existingEntry.forkRequesterUserEntryId }
      : {}),
    ...(existingEntry.titleFallbackReady ? { titleFallbackReady: true } : {}),
    ...(existingEntry.localWorkspaceHandoff
      ? { localWorkspaceHandoff: existingEntry.localWorkspaceHandoff }
      : {}),
    ...(existingEntry.priorWorkspace ? { priorWorkspace: existingEntry.priorWorkspace } : {}),
    ...(existingEntry.scheduledMemoryParent
      ? { scheduledMemoryParent: existingEntry.scheduledMemoryParent }
      : {}),
    ...(existingEntry.cliHistoryBoundary
      ? { cliHistoryBoundary: existingEntry.cliHistoryBoundary }
      : {}),
    ...(existingEntry.activeWriterRunId !== undefined
      ? { activeWriterRunId: existingEntry.activeWriterRunId }
      : {}),
    ...(existingEntry.lifecycleRestartScope !== undefined
      ? { lifecycleRestartScope: existingEntry.lifecycleRestartScope }
      : {}),
    ...(existingEntry.lifecycleRunId !== undefined
      ? { lifecycleRunId: existingEntry.lifecycleRunId }
      : {}),
    ...(existingEntry.pendingWorktree ? { pendingWorktree: existingEntry.pendingWorktree } : {}),
    ...(existingEntry.pendingProjectGitUrl !== undefined
      ? { pendingProjectGitUrl: existingEntry.pendingProjectGitUrl }
      : {}),
    ...(existingEntry.transcriptByteCompactionLatch
      ? { transcriptByteCompactionLatch: existingEntry.transcriptByteCompactionLatch }
      : {}),
    ...(existingEntry.sessionDiffBaselineCapture
      ? { sessionDiffBaselineCapture: existingEntry.sessionDiffBaselineCapture }
      : {}),
    ...(existingEntry.resumeAfterRestart
      ? { resumeAfterRestart: existingEntry.resumeAfterRestart }
      : {}),
  };
  return Object.keys(state).length > 0 ? state : undefined;
}

function clearGenerationPrivateFieldsForRotatedSessionPatch(
  existingEntry: InternalSessionEntry,
  publicPatch: Partial<SessionEntry>,
): Partial<InternalSessionEntry> {
  return (Object.hasOwn(publicPatch, "sessionId") &&
    publicPatch.sessionId !== existingEntry.sessionId) ||
    (Object.hasOwn(publicPatch, "lifecycleRevision") &&
      publicPatch.lifecycleRevision !== existingEntry.lifecycleRevision)
    ? {
        ...publicPatch,
        ...SESSION_ENTRY_PRIVATE_CLEAR_PATCH,
      }
    : publicPatch;
}

/** Public reads omit the fork's recorded room; an echoed lineage must not erase it. */
function preserveForkConversationScope(
  persistedEntry: InternalSessionEntry,
  publicPatch: Partial<SessionEntry>,
): Partial<InternalSessionEntry> {
  const persisted = persistedEntry.forkSource;
  const patched = publicPatch.forkSource;
  if (
    !persisted?.conversationScope ||
    !patched ||
    patched.sessionKey !== persisted.sessionKey ||
    patched.sessionId !== persisted.sessionId
  ) {
    return publicPatch;
  }
  return {
    ...publicPatch,
    forkSource: { ...patched, conversationScope: persisted.conversationScope },
  };
}

export function preserveGenerationPrivateFields(
  persistedEntry: InternalSessionEntry,
  inputPatch: Partial<SessionEntry>,
): Partial<InternalSessionEntry> {
  let publicPatch = preserveForkConversationScope(persistedEntry, inputPatch);
  if (Object.hasOwn(publicPatch, "pendingWorktree")) {
    publicPatch = { ...publicPatch };
    delete publicPatch.pendingWorktree;
  }
  const nextSessionId = Object.hasOwn(publicPatch, "sessionId")
    ? publicPatch.sessionId
    : persistedEntry.sessionId;
  const nextLifecycleRevision = Object.hasOwn(publicPatch, "lifecycleRevision")
    ? publicPatch.lifecycleRevision
    : persistedEntry.lifecycleRevision;
  const privateFields = generationValidPrivateFieldsForSameSession(
    persistedEntry,
    nextSessionId,
    nextLifecycleRevision,
  );
  return privateFields
    ? {
        ...publicPatch,
        ...(!Object.hasOwn(publicPatch, "lifecycleRevision") &&
        persistedEntry.lifecycleRevision !== undefined
          ? { lifecycleRevision: persistedEntry.lifecycleRevision }
          : {}),
        ...privateFields,
      }
    : clearGenerationPrivateFieldsForRotatedSessionPatch(persistedEntry, publicPatch);
}
