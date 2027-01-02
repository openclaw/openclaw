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
import { readTranscriptRewriteHops } from "../config/sessions/session-transcript-rewrite-continuity.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { readActivitySummaryBatchFromReplica } from "./session-activity-summary-replica.js";

export async function readActivitySummarySource(
  params: SessionActivitySummaryBatchInput & {
    cfg?: OpenClawConfig;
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
  const rewriteHops = params.rewriteHops ?? readTranscriptRewriteHops(scope);
  const resident =
    !admission &&
    readActivitySummaryBatchFromReplica({ scope, previous: params.previous, rewriteHops });
  if (resident) {
    return resident;
  }
  const { readRestoredSessionTranscript } =
    await import("../config/sessions/session-cold-storage-read.js");
  const { withSessionHistoryWorkerDatabase } =
    await import("../config/sessions/session-transcript-worker-runtime.js");
  const { captureOpenClawStateWorkerContext } =
    await import("../state/openclaw-state-worker-context.js");
  const { prepareGatewaySessionStoreReadSourcesAsync } =
    await import("./session-utils-store-sources.js");
  const env = scope.env ?? process.env;
  const state = captureOpenClawStateWorkerContext({ env });
  const { request: sourceDiscovery } = await prepareGatewaySessionStoreReadSourcesAsync({
    cfg: params.cfg ?? {},
    currentSource: { agentId: options.agentId, path: scope.storePath },
    env,
    registryPath: state.admission.databasePath,
  });
  const assertCurrent = () => {
    params.assertCurrent();
    state.maintenanceScope?.assertAdmission();
    state.admission.assertCurrent();
  };
  assertCurrent();
  return withSessionHistoryWorkerDatabase(options, async (owner) => {
    const read = async () => {
      assertCurrent();
      const source = await owner.readActivitySummarySource({
        history: {
          stateDatabase: { path: state.admission.databasePath, environment: state.environment },
          sourceDiscovery,
        },
        scope,
        previous: params.previous,
        rewriteHops,
        admission,
      });
      assertCurrent();
      return source;
    };
    for (let retry = false; ; retry = true) {
      try {
        return await readRestoredSessionTranscript(scope, read, {
          assertCurrent,
        });
      } catch (error) {
        if (retry || !(error instanceof SessionTranscriptProjectionUnavailableError)) {
          throw error;
        }
        assertCurrent();
        startSessionTranscriptIndexReconcile({
          ...options,
          preferredSessionId: resolved.sessionId,
        });
        await waitForSessionTranscriptProjection(scope);
      }
    }
  });
}
