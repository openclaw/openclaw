import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  assertExistingDatabaseIdentity,
  type DatabasePathIdentity,
} from "../../infra/sqlite-worker-identity.js";
import { invalidateSessionBranchCache } from "./session-accessor.sqlite-branches.js";
import {
  captureNativeSessionWorkerDeletion,
  hasPreparedNativeSessionDeletion,
  withSqliteSessionContextReset,
} from "./session-accessor.sqlite-deletion.js";
import type { retainPreparedSessionSharingFacts } from "./session-accessor.sqlite-entry-cache-publication-state.js";
import { createSessionIdentityResultPublisher } from "./session-accessor.sqlite-identity.js";
import { withSessionEntryWorker } from "./session-accessor.sqlite-replacement-worker.js";
import { toDatabaseOptions, type ResolvedSqliteScope } from "./session-accessor.sqlite-scope.js";
import type { SessionMessageCutMutationParams } from "./session-accessor.types.js";
import { restoreSessionColdTranscript } from "./session-cold-storage.js";
import { runSessionEntryWorkerOperation } from "./session-entry-patch.js";
import { readSessionEntryReadOnlyInWorker } from "./session-entry-read-runtime.js";
import { executeSessionForkOperation } from "./session-fork-domain.js";
import { prepareMessageCutLocalWorkspace } from "./session-message-cut-local-workspace.js";
import type {
  SessionMessageCutCandidate,
  SessionMessageCutIntent,
  SessionMessageCutResult,
  SessionMessageCutPreconditions,
} from "./session-message-cut.types.js";
import { runSessionNativeBindingWorkerOperation } from "./session-native-binding.js";
import { startSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import { newTranscriptStorage } from "./transcript-storage-policy.js";

export async function mutateSessionHistoryInWorker(
  params: SessionMessageCutMutationParams,
  resolved: ResolvedSqliteScope,
  intent: SessionMessageCutIntent,
  source: DatabasePathIdentity,
  native: (
    intent: SessionMessageCutIntent,
    assertCurrent: () => void,
  ) => Promise<SessionMessageCutResult>,
  selection?: ReturnType<typeof retainPreparedSessionSharingFacts>,
  preconditions?: SessionMessageCutPreconditions,
): Promise<SessionMessageCutResult> {
  params.commitGuard?.();
  if (!source.key.startsWith("file:")) {
    return { status: "missing-session" };
  }
  const database = { ...toDatabaseOptions(resolved), path: source.canonicalPath };
  const assertCurrent = () => {
    assertExistingDatabaseIdentity(resolved.path ?? database.path, source.key, source.birthtime);
    params.commitGuard?.();
  };
  const preparedEntry = await readSessionEntryReadOnlyInWorker(
    {
      agentId: resolved.agentId,
      env: database.env,
      sessionKey: intent.sourceKey,
      storePath: database.path,
    },
    assertCurrent,
  );
  if (!preparedEntry?.sessionId) {
    return { status: "missing-session" };
  }
  if (selection) {
    for (;;) {
      const pending = selection.prepareRead();
      if (!pending) {
        break;
      }
      await pending;
    }
    assertCurrent();
    try {
      selection.initialize({ entry: preparedEntry, membership: new Set<string>() });
    } catch {
      return { status: "conflict" };
    } finally {
      selection.release();
    }
  }
  const preparedIntent = {
    ...intent,
    expectedState: intent.expectedState ?? {
      sessionId: preparedEntry.sessionId,
      lifecycleRevision: preparedEntry.lifecycleRevision,
    },
  };
  await restoreSessionColdTranscript(
    {
      agentId: resolved.agentId,
      env: database.env,
      sessionKey: intent.sourceKey,
      storePath: database.path,
      sessionId: preparedEntry.sessionId,
    },
    assertCurrent,
  );
  assertCurrent();
  const mode = intent.mode;
  if (mode !== "fork") {
    if (preparedEntry.worktree) {
      const refused = await withSessionEntryWorker(
        database,
        undefined,
        assertCurrent,
        async (reader, workerSource) =>
          reader.runExisting(workerSource, (worker) =>
            worker.execute({
              type: "session.messageCut.preflight",
              input: {
                sessionId: preparedEntry.sessionId,
                entry: preparedEntry,
                intent: { ...preparedIntent, mode },
                sourceRepositoryWorkspaceId: preconditions?.sourceRepositoryWorkspaceId,
              },
            }),
          ),
      );
      assertCurrent();
      if (refused) {
        return refused;
      }
    }
    preparedIntent.settledLocalWorkspace = await prepareMessageCutLocalWorkspace(
      {
        agentId: resolved.agentId,
        env: database.env,
        sessionKey: intent.sourceKey,
        storePath: database.path,
      },
      preparedEntry,
      assertCurrent,
    );
  }
  const prepareContext = (run: (assertCurrent: () => void) => Promise<SessionMessageCutResult>) =>
    intent.mode === "fork"
      ? run(() => {})
      : withSqliteSessionContextReset(
          resolved,
          { sessionKey: intent.sourceKey, entry: preparedEntry },
          run,
          preconditions?.assertUpstreamCurrent,
        );
  return prepareContext(async (assertPreparedCurrent) => {
    const assertHeld = () => {
      assertCurrent();
      assertPreparedCurrent();
    };
    const entries = [{ sessionKey: intent.sourceKey, entry: preparedEntry }];
    const captured =
      intent.mode === "fork" ? undefined : captureNativeSessionWorkerDeletion(entries);
    if (intent.mode !== "fork" && hasPreparedNativeSessionDeletion() && !captured) {
      return native(preparedIntent, assertHeld);
    }
    const operation: Omit<
      Parameters<
        typeof runSessionEntryWorkerOperation<SessionMessageCutCandidate, SessionMessageCutResult>
      >[0],
      "run"
    > = {
      database,
      databaseIdentity: source.key.slice("file:".length),
      agentId: resolved.agentId,
      assertCurrent: assertHeld,
      onTransactionFacts(facts) {
        if (
          facts === undefined ||
          (isRecord(facts) &&
            (facts.kind === "native-binding-ready" ||
              (facts.kind === "native-binding-storage" && facts.phase === "delete")))
        ) {
          preconditions?.assertUpstreamCurrent?.();
        }
        return false;
      },
      assertCandidate: (candidate) => {
        preconditions?.assertUpstreamCurrent?.();
        if (intent.mode === "fork" && candidate.result.status === "created") {
          preconditions?.assertForkVisibilityAllowed?.(candidate.result.entry.visibility);
        }
      },
      candidateKind: "session-message-cut" as const,
      onAcknowledged(candidate: SessionMessageCutCandidate) {
        if (candidate.result.status === "created") {
          if (candidate.projectionNeedsReconcile) {
            startSessionTranscriptIndexReconcile({
              ...database,
              preferredSessionId: candidate.result.entry.sessionId,
            });
          }
          invalidateSessionBranchCache(database.path, [
            ...candidate.previousSessionIds,
            candidate.result.entry.sessionId,
          ]);
        }
      },
      onCommitted: createSessionIdentityResultPublisher(resolved),
    };
    if (intent.mode === "fork") {
      const sharedPath =
        newTranscriptStorage() === "v2"
          ? await withSessionEntryWorker(database, undefined, assertHeld, (reader, workerSource) =>
              reader.runExisting(workerSource, (worker) =>
                executeSessionForkOperation(worker, database.agentId, {
                  type: "session.messageCut.forkPath",
                  input: { sessionId: preparedEntry.sessionId, entryId: intent.entryId },
                }),
              ),
            )
          : undefined;
      assertHeld();
      return runSessionEntryWorkerOperation<SessionMessageCutCandidate, SessionMessageCutResult>({
        ...operation,
        run: (worker, commit) =>
          commit(() =>
            executeSessionForkOperation(worker, database.agentId, {
              type: "session.messageCut.fork",
              input: {
                agentId: resolved.agentId,
                intent: { ...preparedIntent, mode: "fork" },
                sourceRepositoryWorkspaceId: preconditions?.sourceRepositoryWorkspaceId,
                sharedPath,
              },
            }),
          ),
      });
    }
    const input = {
      agentId: resolved.agentId,
      intent: { ...preparedIntent, mode: intent.mode },
    };
    if (captured) {
      return runSessionNativeBindingWorkerOperation<
        SessionMessageCutCandidate,
        SessionMessageCutResult
      >({
        ...operation,
        entries,
        captured,
        execute: (worker, nativeBindings) =>
          worker.execute({
            type: "session.messageCut.commit",
            input: { ...input, nativeBindings },
          }),
      });
    }
    return runSessionEntryWorkerOperation<SessionMessageCutCandidate, SessionMessageCutResult>({
      ...operation,
      run: (worker, commit) =>
        commit(() =>
          worker.execute({
            type: "session.messageCut.commit",
            input,
          }),
        ),
    });
  });
}
