import { withSessionHistoryWorkerDatabase } from "../config/sessions/session-transcript-worker-runtime.js";
import { readSqliteDatabaseScopedWriteTokenForPath } from "../infra/sqlite-database-admission.js";
import { getActiveContinuationTurnContext } from "../state/continuation-turn-context-store.js";
import type { ContinuationRouteHint } from "../state/continuation-turn-context.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";

type ContinuationRouteClearance = { isCurrent: () => boolean };

const CLEARANCE_READ_ATTEMPTS = 2;

/**
 * Read off the main thread whether anything blocks a contextless effect on this route.
 *
 * The answer holds while the session's write token stands still. The writes that can block a
 * route are unscoped, so they move every session's token, rows keyed by turn id included.
 * Without an answer the claim makes its own read, so a failure here never lets an effect through.
 */
export async function prepareContinuationRouteClearance(
  hint: ContinuationRouteHint,
): Promise<ContinuationRouteClearance | undefined> {
  const { agentId, sessionKey, turnRunId } = hint;
  if (!agentId || !sessionKey || getActiveContinuationTurnContext()) {
    return undefined;
  }
  const env = hint.env ?? process.env;
  const databasePath = resolveOpenClawAgentSqlitePath({ agentId, env });
  const readToken = () => readSqliteDatabaseScopedWriteTokenForPath(databasePath, [sessionKey]);
  for (let attempt = 0; attempt < CLEARANCE_READ_ATTEMPTS; attempt++) {
    const token = readToken();
    if (!token) {
      return undefined;
    }
    let blocked: boolean | undefined;
    try {
      blocked = await withSessionHistoryWorkerDatabase({ agentId, env }, (owner) =>
        owner.readContinuationRouteBlock({ agentId, sessionKey, turnRunId, env }),
      );
    } catch {
      return undefined;
    }
    if (blocked !== false) {
      return undefined;
    }
    if (readToken() === token) {
      return { isCurrent: () => readToken() === token };
    }
  }
  return undefined;
}
