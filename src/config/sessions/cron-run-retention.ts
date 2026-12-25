import { parseCronRunScopeSuffix } from "../../sessions/session-key-utils.js";

type RetainedCronRun = { sessionId?: string; jobId: string };

/** The base cron session that retained a cleaned-up run session, when the key names that run. */
export function retainedCronRunBaseKey(
  sessionKey: string,
  agentId: string,
  run: RetainedCronRun,
): string | undefined {
  const { baseSessionKey, runId } = parseCronRunScopeSuffix(sessionKey);
  return run.sessionId &&
    runId === run.sessionId &&
    baseSessionKey === `agent:${agentId}:cron:${run.jobId}`
    ? baseSessionKey
    : undefined;
}

/** The cron job id in the key, when the key names that session's own run. */
export function cronRunJobId(sessionKey: string, sessionId: string): string | undefined {
  const { baseSessionKey, runId } = parseCronRunScopeSuffix(sessionKey);
  return baseSessionKey && runId === sessionId
    ? baseSessionKey.slice(baseSessionKey.lastIndexOf(":") + 1)
    : undefined;
}

/** True when the retained base session still holds the run's exact session. */
export function holdsRetainedCronRun(
  entry: { sessionId?: string } | undefined,
  run: RetainedCronRun,
): boolean {
  return Boolean(run.sessionId) && entry?.sessionId === run.sessionId;
}
