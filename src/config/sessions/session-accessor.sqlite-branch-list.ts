import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { readSqliteDatabaseWriteTokenForPath } from "../../infra/sqlite-database-admission.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import {
  branchWriteToken,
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

type BranchRead = {
  chatToken: string | undefined;
  snapshot: Promise<SessionBranchSummaryReadResult>;
  controller: AbortController;
  callers: number;
  superseded?: boolean;
  pool?: { getSnapshot(): { pendingTasks: number; maxWorkers: number } };
};

const branchReads = new Map<string, Set<BranchRead>>();
let abandonedRead: BranchRead | undefined; // At most one scan per process outlives its callers.

function startBranchRead(
  key: string,
  chatToken: string | undefined,
  request: SessionBranchSummaryReadRequest,
): BranchRead {
  const writeToken = readSqliteDatabaseWriteTokenForPath(request.database.path);
  const controller = new AbortController();
  const reads = branchReads.get(key) ?? new Set();
  const olderReads = [...reads];
  const load = async () => {
    const [{ runSessionBranchSummaryWorkerRequest }, { sessionStoreLane }] = await Promise.all([
      import("./session-transcript-worker-runtime.js"),
      import("./session-transcript-worker-resources.js"),
    ]);
    const snapshot = await runSessionBranchSummaryWorkerRequest(request, controller.signal, () => {
      read.pool = sessionStoreLane.pool;
    });
    if (snapshot.status === "ok" && !read.superseded && !controller.signal.aborted) {
      for (const older of olderReads) {
        older.superseded = true;
      }
      const { path } = request.database;
      cacheSessionBranchSummaries(path, request.sessionKey, writeToken, snapshot, chatToken);
    }
    return snapshot;
  };
  const read: BranchRead = { chatToken, snapshot: load(), controller, callers: 0 };
  branchReads.set(key, reads.add(read));
  const settle = () => {
    reads.delete(read);
    if (reads.size === 0 && branchReads.get(key) === reads) {
      branchReads.delete(key);
    }
    if (abandonedRead === read) {
      abandonedRead = undefined;
    }
  };
  controller.signal.addEventListener("abort", settle, { once: true });
  void read.snapshot.then(settle, settle);
  return read;
}

async function readSharedBranches(
  key: string,
  chatToken: string | undefined,
  request: SessionBranchSummaryReadRequest,
  signal?: AbortSignal,
) {
  const active = [...(branchReads.get(key) ?? [])].find((read) => read.chatToken === chatToken);
  const read = active ?? startBranchRead(key, chatToken, request);
  read.callers++;
  try {
    return await racePromiseWithAbortSignal(read.snapshot, signal);
  } finally {
    if (--read.callers === 0 && signal?.aborted) {
      const load = read.pool?.getSnapshot();
      if (!load || load.pendingTasks > load.maxWorkers || (abandonedRead ??= read) !== read) {
        read.controller.abort();
      }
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
    const writeToken = readSqliteDatabaseWriteTokenForPath(database.path);
    const cached = readCachedSessionBranchSummaries(database.path, sourceKey, writeToken);
    if (writeToken !== undefined && cached?.writeToken === writeToken) {
      return { status: "ok", branches: cached.branches };
    }
    const chatToken = branchWriteToken(database.path, sourceKey, params.sessionId);
    const key = JSON.stringify([database.path, sourceKey]);
    const load = async () => {
      const read = () =>
        readSharedBranches(
          key,
          chatToken,
          {
            database,
            sessionKey: sourceKey,
            previous: cached,
          },
          params.signal,
        );
      try {
        return await read();
      } catch (error) {
        if (!(error instanceof SessionTranscriptColdError)) {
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
        return read();
      }
    };
    const snapshot = await load();
    if (snapshot.status !== "ok") {
      return snapshot;
    }
    return { status: "ok", branches: cloneSessionBranchSummaries(snapshot.branches) };
  } catch {
    return { status: "failed" };
  }
}
