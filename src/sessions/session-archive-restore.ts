import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { listSessionChildEntriesReadOnly } from "../config/sessions/session-entry-children-read.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { captureSessionEntryMetadataRead } from "../config/sessions/session-entry-source-authority.js";
import {
  composeSessionSourceAssertion,
  sessionEntryCommitGuardOptions,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import { sideChatParentKey } from "../config/sessions/session-subagent-archive.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { SessionWorkStartChangedError } from "../config/sessions/work-start-error.js";
import {
  prepareSessionWorkerPlacementMutationCheckAsync,
  readSessionWorkerPlacementAsync,
  resolveWorkerPlacementArchiveRestoreError,
  type SessionWorkerPlacementContext,
} from "../gateway/worker-environments/session-placement-lifecycle.js";
import { runSessionMutation } from "./session-controller.lifecycle.js";

export async function restoreArchivedSession(params: {
  assertCurrent: SessionSourceAssertion;
  entry: SessionEntry;
  agentId?: string;
  placementContext?: SessionWorkerPlacementContext;
  sessionKey: string;
  storePath: string;
}): Promise<SessionEntry | undefined> {
  const { entry, sessionKey, storePath } = params;
  if (entry.archivedAt === undefined) {
    return entry;
  }
  const scope = { agentId: params.agentId, sessionKey, storePath };
  const metadata = captureSessionEntryMetadataRead(scope, params.assertCurrent);
  let placementContext = params.placementContext;
  if (!placementContext) {
    try {
      placementContext = (
        await import("../gateway/session-worker-placement-context.js")
      ).resolveSessionWorkerPlacementContext();
    } catch {
      return entry;
    }
  }
  const snapshotSessionId = entry.sessionId;
  const snapshotArchivedAt = entry.archivedAt;
  const snapshotLifecycleRevision = entry.lifecycleRevision;
  const canRestore = (
    currentEntry: SessionEntry,
    prepared?: { placement: Awaited<ReturnType<typeof readSessionWorkerPlacementAsync>> },
  ) => {
    if (
      currentEntry.sessionId !== snapshotSessionId ||
      currentEntry.archivedAt !== snapshotArchivedAt ||
      currentEntry.lifecycleRevision !== snapshotLifecycleRevision
    ) {
      return false;
    }
    try {
      const placement = prepared
        ? prepared.placement
        : currentEntry.sessionId
          ? placementContext.workerSessionPlacementService
              ?.getMany([currentEntry.sessionId])
              .get(currentEntry.sessionId)
          : undefined;
      return !resolveWorkerPlacementArchiveRestoreError({
        context: placementContext,
        key: sessionKey,
        placement,
      });
    } catch {
      return false;
    }
  };
  const restored = await runSessionMutation({
    scope: storePath,
    identities: [sessionKey, snapshotSessionId],
    run: async () => {
      const currentEntry = metadata
        ? metadata.readCurrent()
        : await readSessionEntryReadOnlyInWorker(scope);
      if (
        !currentEntry ||
        !canRestore(currentEntry, {
          placement: await readSessionWorkerPlacementAsync({
            context: placementContext,
            sessionId: currentEntry.sessionId,
          }),
        })
      ) {
        return currentEntry;
      }
      let assertCommitAllowed: SessionSourceAssertion | undefined = metadata
        ? () => {
            const current = metadata.readCurrent();
            if (!current || !canRestore(current)) {
              throw new SessionWorkStartChangedError(
                "Session changed while restoring archived work. Retry the request.",
              );
            }
          }
        : undefined;
      assertCommitAllowed = composeSessionSourceAssertion([
        params.assertCurrent,
        assertCommitAllowed,
      ]);
      if (currentEntry.worktree) {
        const { resolveSessionWorktree } = await import("../agents/worktrees/session-lifecycle.js");
        const workspace = await resolveSessionWorktree({
          binding: currentEntry.worktree,
          label: currentEntry.label ?? currentEntry.displayName,
          sessionKey,
          createdAt: currentEntry.createdAt,
          updatedAt: currentEntry.updatedAt,
          deferRestore: true,
          assertCurrent: composeSessionSourceAssertion([
            assertCommitAllowed,
            await prepareSessionWorkerPlacementMutationCheckAsync({
              context: placementContext,
              sessionId: currentEntry.sessionId,
            }),
          ]),
        });
        assertCommitAllowed = composeSessionSourceAssertion([
          assertCommitAllowed,
          workspace?.assertCurrent,
        ]);
      }
      const updatedEntry = await patchSessionEntryCore(
        scope,
        (current) =>
          canRestore(current)
            ? { archivedAt: undefined, archivedBy: undefined, archiveReason: undefined }
            : null,
        sessionEntryCommitGuardOptions(assertCommitAllowed),
      );
      return updatedEntry ?? undefined;
    },
  });
  if (restored && restored.archivedAt === undefined) {
    for (const child of await listSessionChildEntriesReadOnly(scope)) {
      if (
        sideChatParentKey(child.entry) === sessionKey &&
        (child.entry.archivedAt ?? 0) >= snapshotArchivedAt
      ) {
        await restoreArchivedSession({
          ...params,
          entry: child.entry,
          placementContext,
          sessionKey: child.sessionKey,
        });
      }
    }
  }
  return restored;
}
