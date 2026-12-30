import { raceWithTimeout } from "@openclaw/retry";
import { withSessionHistoryWorkerDatabase } from "../config/sessions/session-transcript-worker-runtime.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import {
  getSqliteDatabaseAdmissionIdentityForPath,
  readSqliteDatabaseScopedWriteTokenForPath,
} from "../infra/sqlite-database-admission.js";
import { readDatabasePathIdentity } from "../infra/sqlite-worker-identity.js";
import { getActiveContinuationTurnContext } from "../state/continuation-turn-context-store.js";
import type { ContinuationRouteHint } from "../state/continuation-turn-context.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";

type ContinuationRouteClearance = { isCurrent: () => boolean };

const CLEARANCE_READ_ATTEMPTS = 2;

export async function prepareContinuationRouteClearance(
  hint: ContinuationRouteHint,
  signal?: AbortSignal,
): Promise<ContinuationRouteClearance | undefined> {
  if (!hint.agentId || !hint.sessionKey || getActiveContinuationTurnContext()) {
    return undefined;
  }
  const none = () => undefined;
  return raceWithTimeout(
    readContinuationRouteClearance({ ...hint, agentId: hint.agentId, sessionKey: hint.sessionKey }),
    resolveTimeoutMs("continuation.route-clearance", 1_000),
    none,
    { ref: false, signal, onAbort: none },
  ).catch(none);
}

async function readContinuationRouteClearance({
  agentId,
  sessionKey,
  turnRunId,
  env = process.env,
}: ContinuationRouteHint & { agentId: string; sessionKey: string }): Promise<
  ContinuationRouteClearance | undefined
> {
  const databasePath = resolveOpenClawAgentSqlitePath({ agentId, env });
  const readToken = () => readSqliteDatabaseScopedWriteTokenForPath(databasePath, [sessionKey]);
  const admitted = getSqliteDatabaseAdmissionIdentityForPath(databasePath);
  const current = await readDatabasePathIdentity(databasePath);
  if (admitted && (admitted.key !== current.key || admitted.birthtime !== current.birthtime)) {
    return undefined;
  }
  for (let attempt = 0; attempt < CLEARANCE_READ_ATTEMPTS; attempt++) {
    const token = readToken();
    if (!token) {
      return undefined;
    }
    const blocked = await withSessionHistoryWorkerDatabase({ agentId, env }, (owner) =>
      owner.readContinuationRouteBlock({ agentId, sessionKey, turnRunId, env }),
    );
    if (blocked !== false) {
      return undefined;
    }
    if (readToken() === token) {
      return { isCurrent: () => readToken() === token };
    }
  }
  return undefined;
}
