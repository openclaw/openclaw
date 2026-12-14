import { ToolInputError } from "../agents/tool-input-error.js";
import { parseAutomationResult } from "../cron/automation-result.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import {
  getAgentRunContext,
  getAgentRunContextOwnership,
  hasAgentRunContextExecutionOwner,
  getAgentRunLifecycleGeneration,
  listAgentRunsForSession,
  validateAgentRunDelegatedAuthority,
} from "./agent-run-registry.js";
import type { AutomationResult } from "./agent-run-registry.types.js";

export const CRON_RUN_ENDED_ERROR = "cron run has ended; inspect the result in its run record";

export function isEndedCronRun(sessionKey: string): boolean {
  return (
    isCronRunSessionKey(sessionKey) &&
    !listAgentRunsForSession({ sessionKey, anySessionId: true }).some(
      (run) =>
        getAgentRunContext(run.runId)?.cronRunsByJobId?.size &&
        hasAgentRunContextExecutionOwner(run.runId),
    )
  );
}

export function cronRunAcceptance(
  sessionKey: string,
  producer: (() => void) | undefined,
): (() => void) | undefined {
  const assertAccepted = () => {
    producer?.();
    if (isEndedCronRun(sessionKey)) {
      throw new Error(CRON_RUN_ENDED_ERROR);
    }
  };
  assertAccepted();
  return assertAccepted;
}

export function readAutomationDisplayState(
  runId: string | undefined,
): "ordinary" | "checking" | "quiet" {
  const invocations = runId ? getAgentRunContext(runId)?.cronRunsByJobId : undefined;
  if (!invocations?.size) {
    return "ordinary";
  }
  for (const invocation of invocations.values()) {
    if (invocation.result?.outcome === "no_change") {
      return "quiet";
    }
  }
  return "checking";
}

export function hasMeaningfulAutomationResult(runId: string | undefined): boolean {
  const invocations = runId ? getAgentRunContext(runId)?.cronRunsByJobId : undefined;
  return [...(invocations?.values() ?? [])].some(
    (invocation) => invocation.result !== undefined && invocation.result.outcome !== "no_change",
  );
}

/**
 * The single `next_check` availability decision: the run must still have an
 * execution owner and its job must have pacing (or a one-shot continuation)
 * enabled right now. Both the writer and the read-only companion call this, so
 * the advice and the write cannot disagree about the pacing flag.
 */
function assertCronNextCheckProposalAvailable(runId: string, jobId: string) {
  const context = getAgentRunContext(runId);
  const cronRun = context?.cronRunsByJobId?.get(jobId);
  if (!cronRun || !hasAgentRunContextExecutionOwner(runId)) {
    throw new Error("cron next_check is only available to the currently running job");
  }
  if (!cronRun.nextCheckEnabled) {
    throw new Error("cron next_check requires pacing or a one-shot session continuation");
  }
  return cronRun;
}

export function recordCronNextCheckProposal(runId: string, jobId: string, delayMs: number): void {
  assertCronNextCheckProposalAvailable(runId, jobId).nextCheckMs = delayMs;
}

/**
 * Read-only companion to `recordCronNextCheckProposal`: reports whether a
 * `next_check` proposal from this run would be accepted, reading the same run
 * context, execution-owner check and live pacing flag the writer reads.
 * Recovery calls this so it does not keep a second pacing decision.
 */
export function isCronNextCheckProposalAvailable(runId: string, jobId: string): boolean {
  try {
    assertCronNextCheckProposalAvailable(runId, jobId);
    return true;
  } catch {
    return false;
  }
}

export function createAutomationRunGuard(runId: string, jobId: string): () => void {
  const context = getAgentRunContext(runId);
  const run = context?.cronRunsByJobId?.get(jobId);
  const owners = getAgentRunContextOwnership(runId);
  const claims = new Set(owners?.claimIds);
  const delegatedAuthority = context?.delegatedAuthority;
  return () => {
    if (
      !context ||
      !run?.assertCurrent ||
      run.closed ||
      getAgentRunContext(runId) !== context ||
      context.cronRunsByJobId?.get(jobId) !== run ||
      context.lifecycleGeneration !== getAgentRunLifecycleGeneration() ||
      (owners &&
        (getAgentRunContextOwnership(runId) !== owners ||
          owners.clearRequested ||
          ![...claims].some((claim) => owners.claimIds.has(claim)))) ||
      (delegatedAuthority && !validateAgentRunDelegatedAuthority(delegatedAuthority))
    ) {
      throw new Error("Automation invocation is no longer active");
    }
    run.assertCurrent();
  };
}

export function createAutomationResultRecorder(
  runId: string,
  jobId: string,
): (result: unknown) => AutomationResult {
  const run = getAgentRunContext(runId)?.cronRunsByJobId?.get(jobId);
  const assertCurrent = createAutomationRunGuard(runId, jobId);
  return (result) => {
    assertCurrent();
    if (!run) {
      throw new Error("record_result is only available to the currently running automation");
    }
    const normalized = parseAutomationResult(result);
    if (run.result) {
      if (normalized?.outcome === run.result.outcome && normalized.summary === run.result.summary) {
        return run.result;
      }
      throw new Error("record_result already accepted for this automation run");
    }
    if (!normalized) {
      throw new ToolInputError(
        "Set outcome to no_change, progress, done, blocked, or needs_attention. Include a trimmed summary of 1–2000 characters unless outcome is no_change.",
      );
    }
    run.result = normalized;
    return normalized;
  };
}

export function consumeCronNextCheckProposal(runId: string, jobId: string): number | undefined {
  const context = getAgentRunContext(runId);
  const cronRuns = context?.cronRunsByJobId;
  const cronRun = cronRuns?.get(jobId);
  if (!cronRun) {
    return undefined;
  }
  cronRuns?.delete(jobId);
  if (cronRuns?.size === 0 && context) {
    delete context.cronRunsByJobId;
  }
  return cronRun.nextCheckMs;
}
