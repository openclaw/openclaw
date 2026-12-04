import { randomInt } from "node:crypto";
import { setImmediate as yieldToGateway } from "node:timers/promises";
import { executeSqliteQueryTakeFirstSync } from "../../infra/kysely-sync.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import {
  getOpenClawAgentDatabaseIfOpen,
  withOpenClawAgentDatabaseRuntime,
  runOpenClawAgentWriteTransaction,
  resolveOpenClawAgentSqlitePath,
  type OpenClawAgentDatabase,
  type OpenClawAgentDatabaseOptions,
} from "../../state/openclaw-agent-db.js";
import {
  captureOpenClawAgentDatabaseExecutionAsync,
  supportsOpenClawAgentDatabaseExecution,
} from "../../state/openclaw-agent-execution.js";
import {
  openOpenClawAgentSqliteWorkerStore,
  type OpenClawAgentSqliteWorkerStore,
} from "../../state/openclaw-agent-worker-store.js";
import {
  getSessionKysely,
  runExclusiveSqliteSessionWrite,
} from "./session-accessor.sqlite-scope.js";
import type { SqliteSessionWriteOperation } from "./session-accessor.sqlite-write-operation.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import {
  publishUnchangedSessionTranscriptAuthority,
  publishUnchangedSessionTranscriptReceipts,
} from "./session-transcript-authority.js";
import { maintainTranscriptCjkIndex } from "./session-transcript-cjk-index.js";
import { drainTranscriptIndexStatus } from "./session-transcript-index-maintenance.js";
import { isSessionTranscriptIndexReady } from "./session-transcript-index-readiness.js";
import {
  deleteOrphanedTranscriptIndexRowsInTransaction,
  listSessionsNeedingTranscriptIndexReconcile,
} from "./session-transcript-index.js";
import type {
  TranscriptProjectionPublicationOperations,
  ProjectionPublisher,
} from "./session-transcript-projection-publication.worker.js";
import {
  appendPreparedSessionTranscriptProjectionChunkInTransaction,
  claimPreparedSessionTranscriptProjectionInTransaction,
  deletePreparedSessionTranscriptProjectionChunkInTransaction,
  finalizePreparedSessionTranscriptProjectionInTransaction,
  type PreparedSessionTranscriptProjectionMetadata,
} from "./session-transcript-projection-rebuild.js";
import type { EncodedTranscriptFtsChunk } from "./session-transcript-reconcile.worker.js";

const PROJECTION_WRITE_CHUNK_ROWS = 512;
export type ReconcileDatabaseOptions = OpenClawAgentDatabaseOptions & {
  env: NodeJS.ProcessEnv;
  path: string;
  assertCurrent?: () => void;
};
export type ActivePreparedProjection = {
  claimId: number;
  plan: PreparedSessionTranscriptProjectionMetadata;
};
type ProjectionStatus = TranscriptProjectionPublicationOperations["listPendingSessions"]["output"];
type ProjectionRows = Parameters<
  typeof appendPreparedSessionTranscriptProjectionChunkInTransaction
>[1];
/** Enumerate the admission backlog without waiting for a quiet revision. */
export async function readTranscriptIndexBacklog(
  client: OpenClawAgentSqliteWorkerStore<TranscriptProjectionPublicationOperations>,
  assertCurrent: () => void,
  signal: AbortSignal,
): Promise<ProjectionStatus> {
  let traversal: ProjectionStatus["traversal"];
  while (true) {
    assertCurrent();
    const status = await drainTranscriptIndexStatus<ProjectionStatus>(async () => {
      const receipt = await client.executeExisting(
        { type: "listPendingSessions", input: undefined },
        assertCurrent,
        { signal },
      );
      return receipt?.value ?? { sessionIds: [], hasMore: false, traversalComplete: true };
    }, traversal);
    assertCurrent();
    traversal = status.traversal;
    if (!status.hasMore || status.traversalComplete) {
      return status;
    }
    await yieldToGateway();
  }
}

export async function runProjectionWrite<T>(
  databaseOptions: ReconcileDatabaseOptions,
  operationLabel: Extract<SqliteSessionWriteOperation, `sessions.transcript-index.${string}`>,
  operation: (database: OpenClawAgentDatabase) => T,
  signal?: AbortSignal,
): Promise<T> {
  return await runExclusiveSqliteSessionWrite(
    databaseOptions,
    async () => {
      const write = () => {
        databaseOptions.assertCurrent?.();
        return runOpenClawAgentWriteTransaction(operation, databaseOptions, { operationLabel });
      };
      return !getOpenClawAgentDatabaseIfOpen(databaseOptions)
        ? withOpenClawAgentDatabaseRuntime(databaseOptions, write, databaseOptions.assertCurrent)
        : write();
    },
    operationLabel,
    undefined,
    "foreground",
    signal,
  );
}

export async function claimPreparedSessionTranscriptProjection(
  databaseOptions: ReconcileDatabaseOptions,
  plan: PreparedSessionTranscriptProjectionMetadata,
  publication?: ProjectionPublisher,
): Promise<ActivePreparedProjection | undefined> {
  const claimId = -randomInt(1, 2 ** 47);
  const claimed = publication
    ? await publication.execute({ type: "claim", input: { plan, claimId } })
    : await runProjectionWrite(databaseOptions, "sessions.transcript-index.claim", (database) =>
        claimPreparedSessionTranscriptProjectionInTransaction(database.db, plan, claimId),
      );
  if (!claimed) {
    return undefined;
  }

  let deleteResult = { hasMore: true };
  while (deleteResult.hasMore) {
    const input = {
      claimId,
      maxRowsPerTable: PROJECTION_WRITE_CHUNK_ROWS,
      sessionId: plan.sessionId,
    };
    deleteResult = publication
      ? await publication.execute({ type: "deleteChunk", input })
      : await runProjectionWrite(
          databaseOptions,
          "sessions.transcript-index.delete-chunk",
          (database) =>
            deletePreparedSessionTranscriptProjectionChunkInTransaction(database.db, input),
        );
    await yieldToGateway();
  }
  return { claimId, plan };
}

function decodeFtsChunk(chunk: EncodedTranscriptFtsChunk) {
  const decoder = new TextDecoder();
  return chunk.rows.map((row) => ({
    messageId: row.messageId,
    role: row.role,
    text: decoder.decode(
      chunk.textBytes.subarray(row.textByteOffset, row.textByteOffset + row.textByteLength),
    ),
    timestamp: row.timestamp,
  }));
}

export async function appendPreparedProjectionChunk(
  databaseOptions: ReconcileDatabaseOptions,
  active: ActivePreparedProjection,
  rows: { activeRows: ProjectionRows["activeRows"] } | { ftsChunk: EncodedTranscriptFtsChunk },
  publication?: ProjectionPublisher,
): Promise<void> {
  const input = {
    claimId: active.claimId,
    ...("activeRows" in rows ? rows : { ftsRows: decodeFtsChunk(rows.ftsChunk) }),
    sessionId: active.plan.sessionId,
  };
  if (publication) {
    await publication.execute({ type: "appendChunk", input });
  } else {
    await runProjectionWrite(
      databaseOptions,
      "activeRows" in rows
        ? "sessions.transcript-index.active-chunk"
        : "sessions.transcript-index.fts-chunk",
      (database) => appendPreparedSessionTranscriptProjectionChunkInTransaction(database.db, input),
    );
  }
  await yieldToGateway();
}

export async function finalizePreparedProjection(
  databaseOptions: ReconcileDatabaseOptions,
  active: ActivePreparedProjection,
  publication?: ProjectionPublisher,
): Promise<boolean> {
  if (publication) {
    const result = await publication.execute({ type: "finalize", input: active });
    publishUnchangedSessionTranscriptReceipts(result.transcriptPublication);
    if (result.sessionKey !== undefined) {
      sessionChanges.emit({
        storePath: databaseOptions.path,
        sessionKey: result.sessionKey,
        scope: "transcript",
        facts: { kind: "unchanged" },
      });
    }
    return result.finalized;
  }
  return await runProjectionWrite(
    databaseOptions,
    "sessions.transcript-index.finalize",
    (database) => {
      const finalized = finalizePreparedSessionTranscriptProjectionInTransaction(
        database.db,
        active.plan,
        active.claimId,
      );
      const session =
        finalized &&
        executeSqliteQueryTakeFirstSync(
          database.db,
          getSessionKysely(database.db)
            .selectFrom("session_windows")
            .select("session_key")
            .where("session_id", "=", active.plan.sessionId),
        );
      if (session) {
        publishUnchangedSessionTranscriptAuthority(database, session.session_key);
        sessionChanges.emit(
          {
            storePath: database.path,
            sessionKey: session.session_key,
            scope: "transcript",
            facts: { kind: "unchanged" },
          },
          database.db,
        );
      }
      return finalized;
    },
  );
}

/** Consume the projection writer's committed readiness before borrowing a native writer. */
export async function readSessionTranscriptIndexStatus(
  params: OpenClawAgentDatabaseOptions,
  assertCurrent?: () => void,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  assertCurrent?.();
  if (
    captureSessionActorStorageOwner(
      { ...params, storePath: params.path },
      { assertCurrent() {}, authorize() {} },
    )
  ) {
    // Memory history is derived from the committed actor, without an asynchronous index.
    return false;
  }
  const options: ReconcileDatabaseOptions = {
    ...params,
    env: { ...(params.env ?? process.env) },
    path: resolveOpenClawAgentSqlitePath(params),
    assertCurrent,
  };
  if (isSessionTranscriptIndexReady(options.path)) {
    return false;
  }
  const execution = supportsOpenClawAgentDatabaseExecution(options)
    ? await captureOpenClawAgentDatabaseExecutionAsync(options)
    : undefined;
  let client: OpenClawAgentSqliteWorkerStore<TranscriptProjectionPublicationOperations> | undefined;
  try {
    signal?.throwIfAborted();
    assertCurrent?.();
    if (execution) {
      client = await openOpenClawAgentSqliteWorkerStore<TranscriptProjectionPublicationOperations>(
        options,
        { execution },
        {
          moduleUrl: resolveRuntimeWorkerUrl(
            runtimeProcessEntrypoints.sessionTranscriptProjectionPublication,
          ),
          input: undefined,
        },
      );
    }
    const status = client
      ? await drainTranscriptIndexStatus(async () => {
          const receipt = await client!.executeExisting(
            { type: "preflight", input: undefined },
            () => {
              assertCurrent?.();
              execution!.assertCurrent();
            },
            { signal },
          );
          return receipt?.value ?? { hasPending: false, hasMore: false, traversalComplete: true };
        })
      : await runProjectionWrite(
          options,
          "sessions.transcript-index.preflight",
          (database) => {
            deleteOrphanedTranscriptIndexRowsInTransaction(database.db);
            return {
              hasPending: listSessionsNeedingTranscriptIndexReconcile(database.db, 1).length > 0,
              hasMore: maintainTranscriptCjkIndex(database.db, true),
            };
          },
          signal,
        );
    assertCurrent?.();
    return status.hasMore || status.hasPending;
  } finally {
    try {
      await client?.close();
    } finally {
      await execution?.release();
    }
  }
}
