import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { wasArchivedWithMainChat } from "../config/sessions/session-entry-provenance.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { captureSessionEntryMetadataRead } from "../config/sessions/session-entry-source-authority.js";
import {
  composeSessionSourceAssertion,
  sessionEntryCommitGuardOptions,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import { listSideChats } from "../config/sessions/session-subagent-archive.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { SessionWorkStartChangedError } from "../config/sessions/work-start-error.js";
import {
  prepareSessionWorkerPlacementMutationCheckAsync,
  readSessionWorkerPlacementAsync,
  resolveWorkerPlacementArchiveRestoreError,
  type SessionWorkerPlacementContext,
} from "../gateway/worker-environments/session-placement-lifecycle.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runSessionMutation } from "./session-controller.lifecycle.js";
import { parseAgentSessionKey } from "./session-key-utils.js";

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
      currentEntry.createdSurface !== entry.createdSurface ||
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
  let unarchived = false;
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
      let accepted = false;
      const updatedEntry = await patchSessionEntryCore(
        scope,
        (current) => {
          accepted = canRestore(current);
          return accepted
            ? {
                archivedAt: undefined,
                archivedBy: undefined,
                archiveReason: undefined,
                $archivedWithParentAt: undefined,
              }
            : null;
        },
        sessionEntryCommitGuardOptions(assertCommitAllowed),
      );
      unarchived = accepted && updatedEntry !== null;
      return updatedEntry ?? undefined;
    },
  });
  const agentId = params.agentId ?? parseAgentSessionKey(sessionKey)?.agentId;
  if (unarchived && agentId) {
    const reportFailure = (key: string, error: unknown) =>
      createSubsystemLogger("sessions").warn(
        `side chat restore did not finish for ${key}: ${formatErrorMessage(error)}`,
      );
    const sideChats = await listSideChats(getRuntimeConfigSnapshot() ?? {}, {
      agentId,
      sessionKey,
      storePath,
    }).catch((error: unknown) => {
      reportFailure(sessionKey, error);
      return [];
    });
    for (const sideChat of sideChats) {
      if (wasArchivedWithMainChat(sideChat.entry)) {
        await restoreArchivedSession({
          ...params,
          ...sideChat.store,
          entry: sideChat.entry,
          placementContext,
          sessionKey: sideChat.sessionKey,
        }).catch((error: unknown) => reportFailure(sideChat.sessionKey, error));
      }
    }
  }
  return restored;
}
