import { projectSessionDeliveryChange, projectThreadTitle } from "./metadata-projection.js";
import type { SessionEntryWithForkRequesterInput } from "./session-entry-lineage.js";
import { SESSION_ENTRY_PRIVATE_CLEAR_PATCH } from "./session-entry-projection.js";
import { deliveryWithoutMirroredTitle, sessionThreadTitleRoute } from "./thread-title.js";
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
  const publicPatch = preserveForkConversationScope(persistedEntry, inputPatch);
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
  // A partial patch can carry both identity fields. Only a returned title route or
  // a legacy entry carrying delivery identifies a snapshot of the previous title.
  const snapshot =
    publicPatch.topicNameRoute !== undefined ||
    (writesDelivery && publicPatch.sessionId !== undefined && publicPatch.updatedAt !== undefined);
  const delivery = writesDelivery ? publicPatch.delivery : persistedEntry.delivery;
  const includesTitle = Object.hasOwn(publicPatch, "topicName");
  const route = snapshot || includesTitle ? sessionThreadTitleRoute({ delivery }) : undefined;
  const scoped = Boolean(
    topicNameRoute !== undefined ||
    otherThreadTitles ||
    route ||
    (writesDelivery &&
      (snapshot || includesTitle) &&
      sessionThreadTitleRoute({ delivery: persistedEntry.delivery })),
  );
  const scopedSnapshot = snapshot && (scoped || publicPatch.topicNameRoute !== undefined);
  const copiedTitle =
    scopedSnapshot && publicPatch.topicName && publicPatch.displayName === publicPatch.topicName;
  const presentation =
    !copiedTitle &&
    Object.hasOwn(publicPatch, "displayName") &&
    publicPatch.displayName !== persistedEntry.displayName
      ? { ...persistedEntry, displayName: publicPatch.displayName }
      : persistedEntry;
  const writesTitle = !scopedSnapshot && includesTitle;
  const keepTitle = scopedSnapshot || (!writesTitle && (topicName || topicNameRoute !== undefined));
  const editScopedTitle = writesTitle && scoped;
  const editTitle = editScopedTitle || (writesTitle && publicPatch.topicName !== topicName);
  const nextDelivery =
    scopedSnapshot && writesDelivery
      ? deliveryWithoutMirroredTitle(publicPatch)
      : editTitle
        ? deliveryWithoutMirroredTitle({ topicName, topicNameRoute, delivery })
        : delivery;
  const patch: Partial<InternalSessionEntry> = {
    ...publicPatch,
    ...(!Object.hasOwn(publicPatch, "lifecycleRevision") &&
    persistedEntry.lifecycleRevision !== undefined
      ? { lifecycleRevision: persistedEntry.lifecycleRevision }
      : {}),
    ...sameSessionPrivateFields(persistedEntry),
    ...(keepTitle
      ? { topicName, topicNameRoute, topicNameSource, displayName: presentation.displayName }
      : {}),
  };
  if (editScopedTitle) {
    return {
      ...patch,
      ...(nextDelivery !== delivery ? { delivery: nextDelivery } : {}),
      ...projectThreadTitle(
        presentation,
        sessionThreadTitleRoute(persistedEntry),
        route,
        publicPatch.topicName
          ? {
              topicName: publicPatch.topicName,
              topicNameSource: publicPatch.topicNameSource ?? "explicit",
            }
          : undefined,
      ),
    };
  }
  if (writesDelivery || nextDelivery !== delivery) {
    Object.assign(patch, projectSessionDeliveryChange(presentation, nextDelivery));
  }
  if (!editTitle) {
    return patch;
  }
  return {
    ...patch,
    topicNameSource: publicPatch.topicName ? publicPatch.topicNameSource : undefined,
    topicNameRoute: publicPatch.topicName
      ? topicName
        ? topicNameRoute
        : publicPatch.topicNameRoute
      : undefined,
    ...(topicName && presentation.displayName === topicName
      ? { displayName: publicPatch.topicName }
      : {}),
  };
}
