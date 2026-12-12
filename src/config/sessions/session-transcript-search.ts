import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import type { OpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution-contract.js";
import {
  captureOpenClawAgentDatabaseExecutionAsync,
  supportsOpenClawAgentDatabaseExecution,
} from "../../state/openclaw-agent-execution.js";
import {
  captureLifecycleDatabaseScope,
  prepareSqliteScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { withSessionActorStorage } from "./session-actor-storage-acquisition.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { readSessionTranscriptIndexStatus } from "./session-transcript-projection-writer.js";
import {
  isSessionTranscriptIndexReconcileRunning,
  startSessionTranscriptIndexReconcile,
} from "./session-transcript-reconcile.js";
import { validateSessionTranscriptSearchQuery } from "./session-transcript-search-policy.js";
import {
  sessionSearchTiming,
  startSessionSearchPhase,
} from "./session-transcript-search-timing.js";
import type {
  SessionTranscriptSearchParams,
  SessionTranscriptSearchResult,
  SessionTranscriptSearchFilter,
} from "./session-transcript-search.types.js";
import { transcriptSearchLane } from "./session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";

const INDEX_STATUS_BUDGET_MS = 150;

/** Search committed memory facts or the durable worker; reconciliation remains host-owned. */
export async function searchSessionTranscripts(
  params: SessionTranscriptSearchParams,
  preparedDatabase?: { agentId: string; path: string },
  filterCandidates?: SessionTranscriptSearchFilter,
): Promise<SessionTranscriptSearchResult> {
  validateSessionTranscriptSearchQuery(params.query);
  const memory = captureSessionActorStorageOwner(
    {
      ...params,
      storePath: preparedDatabase?.path ?? params.storePath,
    },
    { assertCurrent() {}, authorize() {} },
  );
  if (memory) {
    const query = { type: "session.history.search" as const, input: structuredClone(params) };
    if (memory.binding?.agentId === memory.agentId && memory.binding.path === memory.path) {
      return memory.binding.actor.storage!.read(query, memory.authority);
    }
    const sessionKey = memory.owner?.listSessions(memory.authority)[0]?.target.sessionKey;
    if (sessionKey) {
      const result = await withSessionActorStorage(
        { agentId: memory.agentId, storePath: memory.path, sessionKey, env: params.env },
        {
          authority: memory.authority,
          lifetime: {
            assertCurrent: () => memory.authority.assertCurrent(),
            assertReadable: () => memory.authority.assertCurrent(),
          },
        },
        (binding) => binding.actor.storage.read(query, binding.authority),
      );
      if (result) {
        return result;
      }
    }
    return { hits: [], indexing: false, truncated: false };
  }
  const scope = captureLifecycleDatabaseScope(
    preparedDatabase
      ? {
          agentId: params.agentId,
          databaseAgentId: preparedDatabase.agentId,
          path: preparedDatabase.path,
          env: params.env,
        }
      : await prepareSqliteScope({ ...params, sessionKey: params.sessionKey ?? "" }),
  );
  const options = toDatabaseOptions(scope);
  const request = {
    ...params,
    agentId: scope.agentId,
    env: scope.env,
    sessionKeys: params.sessionKeys?.slice(),
    ...(filterCandidates ? { filterCandidates: true } : {}),
  };
  let statusOwnerUnavailable = false;
  const readIndexStatus = async (assertCurrent: () => void, signal: AbortSignal) => {
    if (statusOwnerUnavailable || isSessionTranscriptIndexReconcileRunning(options)) {
      return true;
    }
    const finish = startSessionSearchPhase("indexStatusMs");
    const deadline = AbortSignal.timeout(INDEX_STATUS_BUDGET_MS);
    const statusSignal = AbortSignal.any([signal, deadline]);
    let indexing = true;
    try {
      indexing = await racePromiseWithAbortSignal(
        () => readSessionTranscriptIndexStatus(options, assertCurrent, statusSignal),
        statusSignal,
      );
    } catch {
      if (!deadline.aborted) {
        signal.throwIfAborted();
        assertCurrent();
        return true;
      }
    } finally {
      finish();
    }
    signal.throwIfAborted();
    assertCurrent();
    if (indexing) {
      startSessionTranscriptIndexReconcile(options);
    }
    return indexing;
  };
  let execution: OpenClawAgentDatabaseExecution | undefined;
  const timing = sessionSearchTiming.getStore();
  const queuedAt = timing ? performance.now() : 0;
  let dispatchedAt: number | undefined;
  try {
    try {
      // Retain writer admission while the search checks projection readiness.
      if (supportsOpenClawAgentDatabaseExecution(options)) {
        execution = await captureOpenClawAgentDatabaseExecutionAsync(options);
      }
    } catch {
      statusOwnerUnavailable = true;
    }
    return await withSessionHistoryWorkerDatabase(
      options,
      async (owner) => {
        const result = await owner.searchTranscripts(
          request,
          (signal) => readIndexStatus(owner.assertCurrent, signal),
          filterCandidates,
          timing
            ? () => {
                dispatchedAt ??= performance.now();
              }
            : undefined,
        );
        owner.assertCurrent();
        return {
          ...result,
          indexing: result.indexing || isSessionTranscriptIndexReconcileRunning(options),
        };
      },
      transcriptSearchLane,
    );
  } catch (error) {
    if (error instanceof WorkerTaskError && error.code === "timeout") {
      throw new WorkerTaskError(
        "Session transcript search timed out; narrow the session selection or use more specific query keywords, then retry. A timeout does not mean that no matching conversation exists.",
        "timeout",
        { cause: error },
      );
    }
    throw error;
  } finally {
    if (timing) {
      const finishedAt = performance.now();
      const admittedAt = dispatchedAt ?? finishedAt;
      timing.admissionMs = (timing.admissionMs ?? 0) + admittedAt - queuedAt;
      timing.workerMs = (timing.workerMs ?? 0) + finishedAt - admittedAt;
    }
    await execution?.release();
  }
}
