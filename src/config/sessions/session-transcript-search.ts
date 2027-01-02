import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { resolveTimeoutMs } from "../timeout-defaults.js";
import {
  captureLifecycleDatabaseScope,
  prepareSqliteScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { withSessionActorStorage } from "./session-actor-storage-acquisition.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { catchUpSessionTranscriptIndexes } from "./session-transcript-reconcile.js";
import { validateSessionTranscriptSearchQuery } from "./session-transcript-search-policy.js";
import { sessionSearchTiming } from "./session-transcript-search-timing.js";
import type {
  SessionTranscriptSearchParams,
  SessionTranscriptSearchResult,
  SessionTranscriptSearchFilter,
} from "./session-transcript-search.types.js";
import { transcriptSearchLane } from "./session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";

export async function searchSessionTranscripts(
  params: SessionTranscriptSearchParams,
  preparedDatabase?: { agentId: string; path: string },
  filterCandidates?: SessionTranscriptSearchFilter,
  onDispatch?: () => void,
  superseded?: AbortSignal,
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
  superseded?.throwIfAborted();
  const stopFlag = superseded && new Int32Array(new SharedArrayBuffer(4));
  superseded?.addEventListener("abort", () => Atomics.store(stopFlag!, 0, 1), { once: true });
  const request = {
    ...params,
    agentId: scope.agentId,
    env: scope.env,
    sessionKeys: params.sessionKeys?.slice(),
    ...(filterCandidates ? { filterCandidates: true } : {}),
    ...(stopFlag ? { stopFlag } : {}),
  };
  const timing = sessionSearchTiming.getStore();
  const queuedAt = timing ? performance.now() : 0;
  let dispatchedAt: number | undefined;
  const read = (signal?: AbortSignal) =>
    withSessionHistoryWorkerDatabase(
      options,
      async (owner) => {
        const result = await owner.searchTranscripts(
          request,
          filterCandidates,
          timing || onDispatch
            ? () => {
                if (dispatchedAt === undefined) {
                  dispatchedAt = performance.now();
                  onDispatch?.();
                }
              }
            : undefined,
          signal,
        );
        owner.assertCurrent();
        return result;
      },
      transcriptSearchLane,
    );
  try {
    let { staleSessionIds, ...result } = await read(superseded);
    if (staleSessionIds) {
      const callers = [getAsyncWorkSignal(), superseded].filter((signal) => signal !== undefined);
      const caller = callers.length ? AbortSignal.any(callers) : undefined;
      const deadline = AbortSignal.timeout(
        params.recentWindow
          ? resolveTimeoutMs("session-search.app-index-catch-up", 1_000)
          : resolveTimeoutMs("session-search.index-catch-up", 5_000),
      );
      const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
      let attempted = new Set<string>();
      while (
        staleSessionIds &&
        (staleSessionIds.length < attempted.size ||
          staleSessionIds.some((sessionId) => !attempted.has(sessionId)))
      ) {
        attempted = new Set(staleSessionIds);
        try {
          await catchUpSessionTranscriptIndexes(options, staleSessionIds, signal);
        } catch {
          caller?.throwIfAborted();
          break;
        }
        try {
          ({ staleSessionIds, ...result } = await read(signal));
        } catch (error) {
          if (!deadline.aborted) {
            throw error;
          }
          caller?.throwIfAborted();
          break;
        }
      }
    }
    return { ...result, indexing: staleSessionIds !== undefined };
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
  }
}
