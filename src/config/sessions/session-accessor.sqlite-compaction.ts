import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  resolveOpenClawAgentSqlitePath,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { readSessionEntryRow, writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { ensureSessionEntryInTransaction } from "./session-accessor.sqlite-initial-entry.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { requireTranscriptEventAppendSnapshot } from "./session-accessor.sqlite-transcript-append-result.js";
import { resolveTranscriptMessageAppendParent } from "./session-accessor.sqlite-transcript-parent.js";
import { readTranscriptContextVersionInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { assertLockedTranscriptWriteAllowed } from "./session-accessor.sqlite-transcript-write-guard.js";
import { appendTranscriptEventSnapshotSync } from "./session-accessor.sqlite-transcript-write.kernel.js";
import type {
  SessionTranscriptRuntimeTarget,
  SessionTranscriptWriteScope,
} from "./session-accessor.types.js";
import type { PreparedCompactionAppend } from "./session-compaction-persistence.types.js";
import { projectCompactionAccountingPatch } from "./session-entry-projection.js";
import type {
  CompactionBoundaryOperations,
  InitialSessionEntryCommit,
} from "./session-manager-write-contract.js";
import { SqliteTranscriptMutationConflictError } from "./session-mutation-conflict-error.js";
import { projectCanonicalSessionEntryShape } from "./store-entry-shape.js";
import { sameSessionTranscriptStorePath } from "./transcript-store-identity.js";
import {
  getOwnedSessionTranscriptInitialWriter,
  SessionTranscriptWriterClaimReboundError,
  withOwnedSessionTranscriptWriterFence,
} from "./transcript-write-context.js";
import type { InternalSessionEntry } from "./types.js";

type CompactionScope = SessionTranscriptRuntimeTarget &
  Pick<
    SessionTranscriptWriteScope,
    "env" | "expectedLifecycleRevision" | "expectedWriterRunId" | "expectedOwner"
  >;
type CompactionParams = {
  prepared: PreparedCompactionAppend;
  transcriptByteCompactionLatch: InternalSessionEntry["transcriptByteCompactionLatch"] | null;
  tokensAfter?: number;
};

type CompactionWorkerContext = {
  database: EngineConnection;
  admit(stage: "transaction" | "commit"): void;
};

/** The metadata worker borrows its canonical connection for the atomic boundary. */
export function persistCompactionBoundaryWithSessionEntryInWorker(
  scope: CompactionScope,
  params: CompactionParams & { initialWriterRunId?: string },
  worker: CompactionWorkerContext,
): CompactionBoundaryOperations["session.transcript.compactionBoundary"]["output"] {
  const fencedScope = withOwnedSessionTranscriptWriterFence(scope);
  const resolved = resolveSqliteTranscriptScope(fencedScope);
  const preparedScope = withOwnedSessionTranscriptWriterFence(params.prepared.scope);
  const preparedTarget = resolveSqliteTranscriptScope(preparedScope);
  if (
    preparedTarget.agentId !== resolved.agentId ||
    preparedTarget.sessionId !== resolved.sessionId ||
    preparedTarget.sessionKey !== resolved.sessionKey ||
    !sameSessionTranscriptStorePath(
      resolveOpenClawAgentSqlitePath(toDatabaseOptions(preparedTarget)),
      resolveOpenClawAgentSqlitePath(toDatabaseOptions(resolved)),
    )
  ) {
    throw new SessionTranscriptWriterClaimReboundError();
  }
  return runOpenClawAgentWriteTransaction(
    (database) => {
      if (database.db !== worker.database) {
        throw new Error("Session compaction lost its borrowed canonical connection");
      }
      worker.admit("transaction");
      let initialEntry: InitialSessionEntryCommit | undefined;
      if (params.prepared.initializeEntry) {
        const entry = { sessionId: resolved.sessionId, updatedAt: Date.now() };
        initialEntry = ensureSessionEntryInTransaction(
          database,
          preparedTarget,
          preparedScope,
          entry,
          params.initialWriterRunId,
        );
        if (initialEntry.fence) {
          Object.assign(fencedScope, initialEntry.fence);
          Object.assign(preparedScope, initialEntry.fence);
        }
        if (!initialEntry.owned) {
          throw new Error("Session transcript header was not persisted");
        }
        getOwnedSessionTranscriptInitialWriter({ sessionTarget: preparedScope })?.assertActive();
      }
      assertLockedTranscriptWriteAllowed(database, resolved, fencedScope);
      const event = {
        ...params.prepared.event,
        parentId: resolveTranscriptMessageAppendParent(database, resolved.sessionId, {
          parentId: params.prepared.event.parentId,
          appendIntent: params.prepared.appendIntent,
        }),
      };
      const expectedVersion = params.prepared.expectedVersion;
      if (
        expectedVersion &&
        (readTranscriptContextVersionInTransaction(database, resolved.sessionId).generation !==
          expectedVersion.generation ||
          (params.prepared.appendIntent === "active-branch" &&
            event.parentId !==
              resolveTranscriptMessageAppendParent(database, resolved.sessionId, {})))
      ) {
        throw new SqliteTranscriptMutationConflictError(resolved.sessionId);
      }
      let projectionNeedsReconcile = false;
      const appended = appendTranscriptEventSnapshotSync(
        preparedScope,
        event,
        { expectedMutationAt: params.prepared.expectedMutationAt },
        {
          scheduleProjectionReconcile: false,
          onProjectionReconcileNeeded: () => {
            projectionNeedsReconcile = true;
          },
        },
        undefined,
        // Catching an inner failure and continuing requires a savepoint on PostgreSQL.
        database,
      );
      const committed = requireTranscriptEventAppendSnapshot(
        appended,
        `Session transcript entry was not persisted: ${event.id}`,
      );
      // The append can publish degraded-summary and CLI-boundary metadata in this transaction.
      const fresh = readSessionEntryRow(database, resolved.sessionKey)?.entry;
      const entry = projectCanonicalSessionEntryShape({
        ...fresh!,
        ...projectCompactionAccountingPatch(fresh!, {
          compactionKind: "context-engine",
          tokensAfter: params.tokensAfter,
          transcriptByteCompactionLatch: params.transcriptByteCompactionLatch,
        }),
      });
      const committedEntry = writeSessionEntry(database, resolved.sessionKey, entry, {
        previousEntry: fresh,
        canonicalPreviousEntry: fresh,
      });
      worker.admit("commit");
      return {
        committed: {
          entry: committedEntry,
          result: event,
          before: committed.before,
          after: committed.after,
        },
        initialEntry,
        projectionNeedsReconcile,
      };
    },
    toDatabaseOptions(resolved),
    { operationLabel: "session.compaction-boundary" },
  );
}
