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
import type { sessionStoreLane } from "./session-transcript-worker-resources.js";
import { normalizeStoreSessionKey } from "./store-entry.js";

type BranchRead = {
  writeToken: string | undefined;
  snapshot: Promise<SessionBranchSummaryReadResult>;
  controller: AbortController;
  callers: number;
  superseded?: boolean;
  pool?: typeof sessionStoreLane.pool;
};

const branchReads = new Map<string, Set<BranchRead>>();
// One scan per process may outlive its callers. It gives way when a new read needs its worker.
let abandonedRead: BranchRead | undefined;

function startBranchRead(
  key: string,
  writeToken: string | undefined,
  request: SessionBranchSummaryReadRequest,
): BranchRead {
  const controller = new AbortController();
  const reads = branchReads.get(key) ?? new Set();
  const olderReads = [...reads];
  const load = async () => {
    const [{ runSessionBranchSummaryWorkerRequest }, { sessionStoreLane }] = await Promise.all([
      import("./session-transcript-worker-runtime.js"),
      import("./session-transcript-worker-resources.js"),
    ]);
    const { pendingTasks, maxWorkers } = sessionStoreLane.pool.getSnapshot();
    if (abandonedRead?.callers === 0 && pendingTasks >= maxWorkers) {
      abandonedRead.controller.abort();
    }
    const snapshot = await runSessionBranchSummaryWorkerRequest(request, controller.signal, () => {
      read.pool = sessionStoreLane.pool;
    });
    if (snapshot.status === "ok" && !read.superseded && !controller.signal.aborted) {
      for (const older of olderReads) {
        older.superseded = true;
      }
      cacheSessionBranchSummaries(request.database.path, request.sessionKey, writeToken, snapshot);
    }
    return snapshot;
  };
  const read: BranchRead = { writeToken, snapshot: load(), controller, callers: 0 };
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
  writeToken: string | undefined,
  request: SessionBranchSummaryReadRequest,
  signal?: AbortSignal,
) {
  const active = [...(branchReads.get(key) ?? [])].find((read) => read.writeToken === writeToken);
  const read = active ?? startBranchRead(key, writeToken, request);
  read.callers++;
  try {
    return await racePromiseWithAbortSignal(read.snapshot, signal);
  } finally {
    if (--read.callers === 0 && signal?.aborted) {
      const load = read.pool?.getSnapshot();
      const idle = load && load.pendingTasks <= load.maxWorkers;
      if (!idle || (abandonedRead ??= read) !== read) {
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
    const key = JSON.stringify([database.path, sourceKey]);
    const load = async () => {
      const read = () =>
        readSharedBranches(
          key,
          writeToken,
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
