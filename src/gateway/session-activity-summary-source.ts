import type { SessionActivitySummaryBatchInput } from "../config/sessions/activity-summary-source.types.js";
import {
  SessionTranscriptProjectionUnavailableError,
  waitForSessionTranscriptProjection,
} from "../config/sessions/session-accessor.js";
import {
  prepareSqliteTranscriptReadScope,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import { resolveSessionTranscriptReadFence } from "../config/sessions/session-transcript-read-fence.js";
import { startSessionTranscriptIndexReconcile } from "../config/sessions/session-transcript-reconcile.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { readActivitySummaryBatchFromReplica } from "./session-activity-summary-replica.js";

export async function readActivitySummarySource(
  params: SessionActivitySummaryBatchInput & {
    assertCurrent: () => void;
  },
) {
  const resolved = await prepareSqliteTranscriptReadScope(params.scope);
  params.assertCurrent();
  const options = toDatabaseOptions(resolved);
  const scope = {
    ...params.scope,
    agentId: resolved.agentId,
    storePath: resolveOpenClawAgentSqlitePath(options),
  };
  const admission = resolveSessionTranscriptReadFence(resolved);
  const resident =
    !admission && readActivitySummaryBatchFromReplica({ scope, previous: params.previous });
  if (resident) {
    return resident;
  }
  const { readRestoredSessionTranscript } =
    await import("../config/sessions/session-cold-storage-read.js");
  const { withSessionHistoryWorkerDatabase } =
    await import("../config/sessions/session-transcript-worker-runtime.js");
  return withSessionHistoryWorkerDatabase(options, async (owner) => {
    const read = async () => {
      params.assertCurrent();
      const source = await owner.readActivitySummarySource({
        scope,
        previous: params.previous,
        admission,
      });
      params.assertCurrent();
      return source;
    };
    for (let retry = false; ; retry = true) {
      try {
        return await readRestoredSessionTranscript(scope, read, {
          assertCurrent: params.assertCurrent,
        });
      } catch (error) {
        if (retry || !(error instanceof SessionTranscriptProjectionUnavailableError)) {
          throw error;
        }
        params.assertCurrent();
        startSessionTranscriptIndexReconcile({
          ...options,
          preferredSessionId: resolved.sessionId,
        });
        await waitForSessionTranscriptProjection(scope);
      }
    }
  });
}
