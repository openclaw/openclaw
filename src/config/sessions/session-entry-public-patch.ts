import { projectSessionDeliveryChange } from "./metadata-projection.js";
import type { SessionEntryWithForkRequesterInput } from "./session-entry-lineage.js";
import { SESSION_ENTRY_PRIVATE_CLEAR_PATCH } from "./session-entry-projection.js";
import type { InternalSessionEntry, SessionEntry } from "./types.js";

function sameSessionPrivateFields(
  existingEntry: SessionEntryWithForkRequesterInput,
  publicPatch: Partial<SessionEntry>,
): Partial<InternalSessionEntry> {
  return {
    ...(existingEntry.forkRequesterUserEntryId
      ? { forkRequesterUserEntryId: existingEntry.forkRequesterUserEntryId }
      : {}),
    ...(existingEntry.titleFallbackReady ? { titleFallbackReady: true } : {}),
    ...(existingEntry.otherThreadTitles
      ? { otherThreadTitles: existingEntry.otherThreadTitles }
      : {}),
    ...((existingEntry.topicName ||
      existingEntry.topicNameRoute !== undefined ||
      existingEntry.otherThreadTitles) &&
    (!Object.hasOwn(publicPatch, "topicName") ||
      (publicPatch.topicNameRoute && existingEntry.otherThreadTitles?.[publicPatch.topicNameRoute]))
      ? {
          topicName: existingEntry.topicName,
          topicNameSource: existingEntry.topicNameSource,
          topicNameRoute: existingEntry.topicNameRoute,
        }
      : {}),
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
}

export function preserveGenerationPrivateFields(
  persistedEntry: InternalSessionEntry,
  publicPatch: Partial<SessionEntry>,
): Partial<InternalSessionEntry> {
  if (
    (Object.hasOwn(publicPatch, "sessionId") &&
      publicPatch.sessionId !== persistedEntry.sessionId) ||
    (Object.hasOwn(publicPatch, "lifecycleRevision") &&
      publicPatch.lifecycleRevision !== persistedEntry.lifecycleRevision)
  ) {
    return { ...publicPatch, ...SESSION_ENTRY_PRIVATE_CLEAR_PATCH };
  }
  return {
    ...publicPatch,
    ...(!Object.hasOwn(publicPatch, "lifecycleRevision") &&
    persistedEntry.lifecycleRevision !== undefined
      ? { lifecycleRevision: persistedEntry.lifecycleRevision }
      : {}),
    ...sameSessionPrivateFields(persistedEntry, publicPatch),
    ...(Object.hasOwn(publicPatch, "delivery")
      ? projectSessionDeliveryChange(persistedEntry, publicPatch.delivery)
      : {}),
  };
}
