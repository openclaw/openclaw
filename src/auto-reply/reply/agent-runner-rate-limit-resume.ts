import { isFailoverError } from "../../agents/failover-error.js";
import { renderRateLimitResumeNotice } from "../../agents/failover/rate-limit-reset-format.js";
import { rateLimitResumeSkipReason } from "../../config/sessions/session-run-lifecycle-projection.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";

/**
 * After a rate-limit failure with every profile in cooldown, record one automatic resume at the
 * soonest cooldown expiry and return the reply line promising it. Returns undefined when nothing
 * was written, so the copy never promises a resume that will not happen.
 */
export async function scheduleRateLimitResumeForFailure(params: {
  error: unknown;
  runId: string;
  sessionKey?: string;
  storePath?: string;
  agentId?: string;
  scheduledAutomation?: boolean;
  replyOperation?: ReplyOperation;
  config?: OpenClawConfig;
}): Promise<string | undefined> {
  const { error, sessionKey, storePath } = params;
  if (!sessionKey || !storePath || params.scheduledAutomation || !isFailoverError(error)) {
    return undefined;
  }
  // Only a rate limit with a known cooldown expiry (every ordered profile cooling, or the
  // user's pinned profile) qualifies; other reasons and unknown resets never schedule.
  if (error.reason !== "rate_limit" || typeof error.soonestCooldownExpiry !== "number") {
    return undefined;
  }
  try {
    const agentId = params.agentId ?? parseAgentSessionKey(sessionKey)?.agentId;
    if (!agentId) {
      return undefined;
    }
    const [{ isRateLimitResumeRuntimeActive, armRateLimitResume }, selection, store] =
      await Promise.all([
        import("../../gateway/rate-limit-resume-runtime.js"),
        import("../../gateway/session-restart-resume-selection.js"),
        import("../../sessions/rate-limit-resume.js"),
      ]);
    if (!isRateLimitResumeRuntimeActive() || rateLimitResumeSkipReason(sessionKey) !== undefined) {
      return undefined;
    }
    const target = { agentId, sessionKey, storePath };
    let operatorSource = params.replyOperation
      ? selection.captureSessionRestartOperatorSource(params.replyOperation)
      : undefined;
    if (isSubagentSessionKey(sessionKey)) {
      // A child turn has no operator of its own. Defer it only under the authority its
      // spawning requester delegated, as the registry recorded it; without that, the child
      // keeps its ordinary failed completion (which already names the reset time).
      if (!operatorSource || operatorSource.kind === "unavailable") {
        const [
          { getSubagentRunsForChildSession },
          { getLatestSubagentRunByChildSessionKeyFromRuns },
        ] = await Promise.all([
          import("../../agents/subagents/registry/subagent-registry-memory.js"),
          import("../../agents/subagents/registry/subagent-registry-queries.js"),
        ]);
        const run = getLatestSubagentRunByChildSessionKeyFromRuns(
          getSubagentRunsForChildSession(sessionKey, agentId),
          sessionKey,
          (entry) => !entry.collect && entry.execution.endedAt === undefined,
          agentId,
        );
        operatorSource = run?.requesterOperatorSource;
      }
      if (!operatorSource || operatorSource.kind === "unavailable") {
        return undefined;
      }
    }
    const record = await store.recordRateLimitResume(target, {
      turnId: params.runId,
      resetAtMs: error.soonestCooldownExpiry,
      operatorSource,
    });
    if (!record) {
      return undefined;
    }
    armRateLimitResume(target, record);
    return renderRateLimitResumeNotice({
      resumeAtMs: record.dueAtMs,
      locale: params.config?.ui?.prefs?.locale,
      timeZone: params.config?.agents?.defaults?.userTimezone,
    });
  } catch {
    // The resume is a convenience; a storage failure must not change the failure reply.
    return undefined;
  }
}

/** A user message retires the session's pending (or attempted) rate-limit resume. */
export async function cancelRateLimitResumeForUserTurn(target: {
  agentId: string;
  sessionKey: string;
  storePath: string;
}): Promise<void> {
  try {
    const runtime = await import("../../gateway/rate-limit-resume-runtime.js");
    // Records only exist where a Gateway runtime fires them; skip storage work elsewhere.
    if (runtime.isRateLimitResumeRuntimeActive()) {
      await runtime.cancelRateLimitResumeForSession(target);
    }
  } catch {
    // Cancellation is best effort; firing re-checks the record under the session writer.
  }
}
