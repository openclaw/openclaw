import { scheduleRateLimitResumeForFailure } from "../../auto-reply/reply/agent-runner-rate-limit-resume.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";

/**
 * A native child (sessions_spawn) fails in the agent command, not the reply runner. Record its
 * pending resume with the shared producer, before the terminal lifecycle event is published, so
 * the registry sees the record when it settles the run. Only child sessions qualify here; other
 * command runs keep their ordinary failure.
 */
export async function recordNativeChildRateLimitResume(params: {
  error: unknown;
  runId: string;
  sessionKey?: string;
  storePath?: string;
  cfg?: OpenClawConfig;
}): Promise<string | undefined> {
  if (!params.sessionKey || !isSubagentSessionKey(params.sessionKey)) {
    return undefined;
  }
  return await scheduleRateLimitResumeForFailure({
    error: params.error,
    runId: params.runId,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    config: params.cfg,
  });
}
