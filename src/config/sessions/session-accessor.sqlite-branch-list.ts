import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { readSqliteDatabaseWriteTokenForPath } from "../../infra/sqlite-database-admission.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import {
  cacheSessionBranchSummaries,
  cloneSessionBranchSummaries,
  readCachedSessionBranchSummaries,
  type SessionBranchSummaryReadRequest,
  type SessionBranchSummaryReadResult,
} from "./session-accessor.sqlite-branches.js";
import { resolveSqliteSessionKey } from "./session-accessor.sqlite-scope-helpers.js";
import { prepareSqliteScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import type { SessionBranchListParams, SessionBranchListResult } from "./session-accessor.types.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import { normalizeStoreSessionKey } from "./store-entry.js";

type PendingBranchRead = {
  writeToken: string | undefined;
  snapshot: Promise<SessionBranchSummaryReadResult>;
  callers: number;
  dispatched: boolean;
  superseded: boolean;
  cancel: () => void;
};

const pendingBranchReads = new Map<string, PendingBranchRead>();

function startBranchRead(
  key: string,
  writeToken: string | undefined,
  request: SessionBranchSummaryReadRequest,
): PendingBranchRead {
  const controller = new AbortController();
  const evict = () => {
    if (pendingBranchReads.get(key) === pending) {
      pendingBranchReads.delete(key);
    }
  };
  const read = async () => {
    const { runSessionBranchSummaryWorkerRequest } =
      await import("./session-transcript-worker-runtime.js");
    const snapshot = await runSessionBranchSummaryWorkerRequest(request, controller.signal, () => {
      pending.dispatched = true;
    });
    if (snapshot.status === "ok" && !pending.superseded) {
      const older = pendingBranchReads.get(key);
      if (older && older !== pending) {
        older.superseded = true;
      }
      cacheSessionBranchSummaries(request.database.path, request.sessionKey, writeToken, snapshot);
    }
    return snapshot;
  };
  const pending: PendingBranchRead = {
    writeToken,
    snapshot: read(),
    callers: 0,
    dispatched: false,
    superseded: false,
    cancel: () => {
      evict();
      controller.abort();
    },
  };
  if (!pendingBranchReads.has(key)) {
    pendingBranchReads.set(key, pending);
  }
  void pending.snapshot.then(evict, evict);
  return pending;
}

async function awaitBranchRead(key: string, pending: PendingBranchRead, signal?: AbortSignal) {
  pending.callers++;
  try {
    return await racePromiseWithAbortSignal(pending.snapshot, signal);
  } finally {
    pending.callers--;
    const servesRetry = pending.dispatched && pendingBranchReads.get(key) === pending;
    if (signal?.aborted && pending.callers === 0 && !servesRetry) {
      pending.cancel();
    }
  }
}

export async function listSessionBranches(
  params: SessionBranchListParams,
): Promise<SessionBranchListResult> {
  const sourceKey = normalizeStoreSessionKey(params.sessionStoreKey ?? params.sessionKey);
  const memory = captureSessionActorStorageOwner(
    { ...params, sessionKey: sourceKey },
    { assertCurrent() {}, authorize() {} },
  );
  if (memory) {
    const assertCurrent = () => {
      memory.binding?.actor.assertReadable();
      memory.authority.assertCurrent();
    };
    const actor = await memory.owner?.acquireExisting(
      resolveSqliteSessionKey(sourceKey, memory.agentId),
      { assertCurrent, assertReadable: assertCurrent },
    );
    if (!actor) {
      return { status: "missing-session" };
    }
    try {
      const result = await actor.storage!.read(
        { type: "session.history.branches", input: {} },
        { ...memory.authority, assertCurrent },
      );
      return result.status === "ok" ? { status: "ok", branches: result.branches } : result;
    } finally {
      await actor.release();
    }
  }
  try {
    const resolved = await prepareSqliteScope(
      {
        ...(params.agentId ? { agentId: params.agentId } : {}),
        ...(params.env ? { env: params.env } : {}),
        sessionKey: sourceKey,
        ...(params.storePath ? { storePath: params.storePath } : {}),
      },
      params.signal,
    );
    const options = toDatabaseOptions(resolved);
    const database = { agentId: options.agentId, path: resolveOpenClawAgentSqlitePath(options) };
    const key = JSON.stringify([database.path, sourceKey]);
    let restored = false;
    for (;;) {
      const writeToken = readSqliteDatabaseWriteTokenForPath(database.path);
      const cached = readCachedSessionBranchSummaries(database.path, sourceKey, writeToken);
      if (writeToken !== undefined && cached?.writeToken === writeToken) {
        return { status: "ok", branches: cached.branches };
      }
      let pending = pendingBranchReads.get(key);
      if (pending && pending.writeToken !== writeToken) {
        if (pending.dispatched && pending.callers === 0) {
          await racePromiseWithAbortSignal(Promise.allSettled([pending.snapshot]), params.signal);
          continue;
        }
        pending = undefined;
      }
      pending ??= startBranchRead(key, writeToken, {
        database,
        sessionKey: sourceKey,
        previous: cached,
      });
      try {
        const snapshot = await awaitBranchRead(key, pending, params.signal);
        return snapshot.status === "ok"
          ? { status: "ok", branches: cloneSessionBranchSummaries(snapshot.branches) }
          : snapshot;
      } catch (error) {
        if (restored || !(error instanceof SessionTranscriptColdError)) {
          throw error;
        }
        const { restoreSessionColdTranscript } = await import("./session-cold-storage.js");
        await restoreSessionColdTranscript(
          { ...params, agentId: resolved.agentId, sessionId: error.sessionId },
          undefined,
          undefined,
          undefined,
          params.signal,
        );
        restored = true;
      }
    }
  } catch {
    return { status: "failed" };
  }
}
