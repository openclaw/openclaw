import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { readSqliteDatabaseWriteTokenForPath } from "../../infra/sqlite-database-admission.js";
import { getOrCreatePromise } from "../../shared/lazy-promise.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import {
  advanceSessionBranchScan,
  cacheSessionBranchSummaries,
  cloneSessionBranchSummaries,
  readCachedSessionBranchSummaries,
  readSessionBranchScan,
  type SessionBranchSummaryReadResult,
} from "./session-accessor.sqlite-branches.js";
import { resolveSqliteSessionKey } from "./session-accessor.sqlite-scope-helpers.js";
import { prepareSqliteScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import type { SessionBranchListParams, SessionBranchListResult } from "./session-accessor.types.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import { normalizeStoreSessionKey } from "./store-entry.js";

const BRANCH_SCAN_PART_ROWS = 5_000;
type BranchListRead = {
  result: SessionBranchSummaryReadResult;
  scan: ReturnType<typeof readSessionBranchScan>;
};
const pendingBranchReads = new Map<string, Promise<BranchListRead>>();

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
    const key = JSON.stringify([database.path, sourceKey, writeToken]);
    const load = async (): Promise<BranchListRead> => {
      const { runSessionBranchSummaryWorkerRequest } =
        await import("./session-transcript-worker-runtime.js");
      let scan = readSessionBranchScan(database.path, sourceKey);
      let previous: typeof cached = cached;
      let sendParts = !params.signal;
      const read = async () => {
        for (;;) {
          params.signal?.throwIfAborted();
          const result = await runSessionBranchSummaryWorkerRequest(
            {
              database,
              sessionKey: sourceKey,
              previous,
              scan: scan && {
                ...scan,
                parts: sendParts ? scan.parts.map((part) => part.toString("base64")) : undefined,
              },
              ...(params.signal ? { maxRows: BRANCH_SCAN_PART_ROWS } : {}),
            },
            params.signal,
          );
          if (result.status !== "partial") {
            return { result, scan };
          }
          sendParts = result.part === undefined;
          if (result.part !== undefined) {
            const parts = [
              ...((result.resumed && scan?.parts) || []),
              Buffer.from(result.part, "base64"),
            ];
            scan = advanceSessionBranchScan(database.path, sourceKey, scan ?? previous, {
              ...result.position,
              parts,
            });
            previous = undefined;
          }
        }
      };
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
    const { result: snapshot, scan } = await (params.signal
      ? racePromiseWithAbortSignal(load(), params.signal)
      : getOrCreatePromise(pendingBranchReads, key, load, { evictOnSettled: true }));
    if (snapshot.status !== "ok") {
      return snapshot;
    }
    cacheSessionBranchSummaries(database.path, sourceKey, writeToken, snapshot, scan);
    return { status: "ok", branches: cloneSessionBranchSummaries(snapshot.branches) };
  } catch {
    return { status: "failed" };
  }
}
