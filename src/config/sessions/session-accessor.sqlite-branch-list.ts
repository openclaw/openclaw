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
  controller: AbortController;
  callers: number;
  dispatched: boolean;
};

type BranchReads = Record<"started" | "settled" | "published", number> & {
  shared?: PendingBranchRead;
};
const branchReads = new Map<string, BranchReads>();

function startBranchRead(
  key: string,
  writeToken: string | undefined,
  request: SessionBranchSummaryReadRequest,
): PendingBranchRead {
  const controller = new AbortController();
  const reads = branchReads.get(key) ?? { started: 0, settled: 0, published: 0 };
  branchReads.set(key, reads);
  const order = ++reads.started;
  const read = async () => {
    const { runSessionBranchSummaryWorkerRequest } =
      await import("./session-transcript-worker-runtime.js");
    const snapshot = await runSessionBranchSummaryWorkerRequest(request, controller.signal, () => {
      pending.dispatched = true;
    });
    if (snapshot.status === "ok" && order > reads.published) {
      reads.published = order;
      cacheSessionBranchSummaries(request.database.path, request.sessionKey, writeToken, snapshot);
    }
    return snapshot;
  };
  const pending = { writeToken, snapshot: read(), controller, callers: 0, dispatched: false };
  reads.shared ??= pending;
  const unshare = () => {
    if (reads.shared === pending) {
      reads.shared = undefined;
    }
  };
  const settle = () => {
    unshare();
    if (++reads.settled === reads.started) {
      branchReads.delete(key);
    }
  };
  controller.signal.addEventListener("abort", unshare, { once: true });
  void pending.snapshot.then(settle, settle);
  return pending;
}

async function awaitBranchRead(key: string, pending: PendingBranchRead, signal?: AbortSignal) {
  pending.callers++;
  try {
    return await racePromiseWithAbortSignal(pending.snapshot, signal);
  } finally {
    const servesRetry = pending.dispatched && branchReads.get(key)?.shared === pending;
    if (--pending.callers === 0 && signal?.aborted && !servesRetry) {
      pending.controller.abort();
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
    for (let restored = false; ; restored = true) {
      const writeToken = readSqliteDatabaseWriteTokenForPath(database.path);
      const cached = readCachedSessionBranchSummaries(database.path, sourceKey, writeToken);
      if (writeToken !== undefined && cached?.writeToken === writeToken) {
        return { status: "ok", branches: cached.branches };
      }
      let pending = branchReads.get(key)?.shared;
      if (!pending || pending.writeToken !== writeToken) {
        const request = { database, sessionKey: sourceKey, previous: cached };
        pending = startBranchRead(key, writeToken, request);
      }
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
      }
    }
  } catch {
    return { status: "failed" };
  }
}
