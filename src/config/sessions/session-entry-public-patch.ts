import { projectSessionDeliveryChange, projectThreadTitle } from "./metadata-projection.js";
import type { SessionEntryWithForkRequesterInput } from "./session-entry-lineage.js";
import { SESSION_ENTRY_PRIVATE_CLEAR_PATCH } from "./session-entry-projection.js";
import {
  deliveryWithoutMirroredTitle,
  mayHavePrivateThreadTitle,
  sessionThreadTitleRoute,
  threadTitleAddress,
} from "./thread-title.js";
import type { InternalSessionEntry, SessionEntry } from "./types.js";

function sameSessionPrivateFields(
  existingEntry: SessionEntryWithForkRequesterInput,
): Partial<InternalSessionEntry> {
  return {
    ...(existingEntry.forkRequesterUserEntryId
      ? { forkRequesterUserEntryId: existingEntry.forkRequesterUserEntryId }
      : {}),
    ...(existingEntry.titleFallbackReady ? { titleFallbackReady: true } : {}),
    ...(existingEntry.lifecycleRevision !== undefined
      ? { lifecycleRevision: existingEntry.lifecycleRevision }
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
  editCopiedTitleSource = false,
): Partial<InternalSessionEntry> {
  const publicPatch = preserveForkConversationScope(persistedEntry, inputPatch);
  const changedGeneration =
    (Object.hasOwn(publicPatch, "sessionId") &&
      publicPatch.sessionId !== persistedEntry.sessionId) ||
    (Object.hasOwn(publicPatch, "lifecycleRevision") &&
      publicPatch.lifecycleRevision !== persistedEntry.lifecycleRevision);
  // Topic titles follow the conversation across resets. Rotating the session
  // must clear writer claims without bypassing title ownership or naming intent.
  const patch = projectTitleFields(persistedEntry, publicPatch, editCopiedTitleSource);
  // A standalone source can edit a saved title selected by delivery. Without
  // a title, retaining "explicit" would prevent the next automatic name.
  if (!patch.topicName && patch.topicNameSource !== undefined) {
    patch.topicNameSource = undefined;
  }
  return {
    ...patch,
    ...(changedGeneration
      ? SESSION_ENTRY_PRIVATE_CLEAR_PATCH
      : sameSessionPrivateFields(persistedEntry)),
  };
}

function projectTitleFields(
  persistedEntry: InternalSessionEntry,
  publicPatch: Partial<InternalSessionEntry>,
  editCopiedTitleSource: boolean,
): Partial<InternalSessionEntry> {
  const { topicName, topicNameRoute, topicNameSource, otherThreadTitles } = persistedEntry;
  const writesDelivery = Object.hasOwn(publicPatch, "delivery");
  // A returned title carries its owner, even when the owner is unknown (null).
  // Delivery, sessionId and updatedAt are all valid fields of a deliberate patch.
  const scopedSnapshot = publicPatch.topicNameRoute !== undefined;
  const delivery = writesDelivery ? publicPatch.delivery : persistedEntry.delivery;
  const writesTitle = !scopedSnapshot && Object.hasOwn(publicPatch, "topicName");
  const address = writesTitle ? sessionThreadTitleRoute({ delivery }) : undefined;
  const route =
    address && threadTitleAddress(topicNameRoute ?? undefined) === address
      ? (topicNameRoute ?? address)
      : address;
  // A private session can receive its first deliberate title before delivery
  // exists. Leave its owner unknown until the caller selects a conversation.
  const editScopedTitle =
    writesTitle &&
    mayHavePrivateThreadTitle({
      chatType: publicPatch.chatType ?? persistedEntry.chatType,
      delivery: delivery ?? persistedEntry.delivery,
    });
  const copiedTitle =
    scopedSnapshot && publicPatch.topicName && publicPatch.displayName === publicPatch.topicName;
  const presentation =
    !copiedTitle &&
    Object.hasOwn(publicPatch, "displayName") &&
    publicPatch.displayName !== persistedEntry.displayName
      ? { ...persistedEntry, displayName: publicPatch.displayName }
      : persistedEntry;
  // A full group replacement drops omitted fields. Partial writes already
  // merge them, so only a private title needs protection from a blank view.
  const keepTitle =
    scopedSnapshot ||
    (!writesTitle &&
      (topicName || topicNameRoute !== undefined) &&
      mayHavePrivateThreadTitle(persistedEntry));
  const editTitle = editScopedTitle || (writesTitle && publicPatch.topicName !== topicName);
  const nextDelivery = editTitle
    ? deliveryWithoutMirroredTitle({ topicName, topicNameRoute, delivery })
    : delivery;
  const patch: Partial<InternalSessionEntry> = {
    ...publicPatch,
    ...(otherThreadTitles ? { otherThreadTitles } : {}),
    ...(keepTitle
      ? {
          topicName,
          topicNameRoute,
          displayName: presentation.displayName,
          topicNameSource,
        }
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
    // A delivery change may have restored a saved title. Compare the read
    // identity to that selection so a stale copy cannot relabel a newer title.
    const matchesSelection =
      editCopiedTitleSource &&
      patch.topicName === publicPatch.topicName &&
      sessionThreadTitleRoute({
        topicName: patch.topicName,
        topicNameRoute: patch.topicNameRoute,
        delivery: nextDelivery,
      }) === (publicPatch.topicNameRoute ?? undefined);
    if (
      patch.topicName &&
      Object.hasOwn(publicPatch, "topicNameSource") &&
      (!scopedSnapshot || matchesSelection)
    ) {
      patch.topicNameSource = publicPatch.topicNameSource;
    }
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
