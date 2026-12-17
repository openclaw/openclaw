import { projectSessionDeliveryChange } from "./metadata-projection.js";
import type { SessionEntryWithForkRequesterInput } from "./session-entry-lineage.js";
import { SESSION_ENTRY_PRIVATE_CLEAR_PATCH } from "./session-entry-projection.js";
import { deliveryWithoutMirroredTitle } from "./thread-title.js";
import type { InternalSessionEntry, SessionEntry } from "./types.js";

function sameSessionPrivateFields(
  existingEntry: SessionEntryWithForkRequesterInput,
): Partial<InternalSessionEntry> {
  return {
    ...(existingEntry.forkRequesterUserEntryId
      ? { forkRequesterUserEntryId: existingEntry.forkRequesterUserEntryId }
      : {}),
    ...(existingEntry.titleFallbackReady ? { titleFallbackReady: true } : {}),
    ...(existingEntry.otherThreadTitles
      ? { otherThreadTitles: existingEntry.otherThreadTitles }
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
  const { topicName, topicNameRoute, topicNameSource, otherThreadTitles } = persistedEntry;
  const writesDelivery = Object.hasOwn(publicPatch, "delivery");
  const scopedSnapshot = Boolean(
    (writesDelivery && (topicNameRoute !== undefined || otherThreadTitles)) ||
    (publicPatch.topicNameRoute && otherThreadTitles?.[publicPatch.topicNameRoute] !== undefined),
  );
  const keepTitle =
    scopedSnapshot ||
    (!Object.hasOwn(publicPatch, "topicName") && (topicName || topicNameRoute !== undefined));
  return {
    ...publicPatch,
    ...(!Object.hasOwn(publicPatch, "lifecycleRevision") &&
    persistedEntry.lifecycleRevision !== undefined
      ? { lifecycleRevision: persistedEntry.lifecycleRevision }
      : {}),
    ...sameSessionPrivateFields(persistedEntry),
    ...(keepTitle ? { topicName, topicNameRoute, topicNameSource } : {}),
    ...(scopedSnapshot && publicPatch.topicName && publicPatch.displayName === publicPatch.topicName
      ? { displayName: persistedEntry.displayName }
      : {}),
    ...(writesDelivery
      ? projectSessionDeliveryChange(
          persistedEntry,
          scopedSnapshot ? deliveryWithoutMirroredTitle(publicPatch) : publicPatch.delivery,
        )
      : {}),
  };
}
