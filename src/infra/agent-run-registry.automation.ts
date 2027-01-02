import { isDeepStrictEqual } from "node:util";
import { ToolInputError } from "../agents/tool-input-error.js";
import { isAutomationChecks, parseAutomationResult } from "../cron/automation-result.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import {
  getAgentRunContext,
  getAgentRunContextOwnership,
  hasAgentRunContextExecutionOwner,
  getAgentRunLifecycleGeneration,
  listAgentRunsForSession,
  validateAgentRunDelegatedAuthority,
} from "./agent-run-registry.js";
import type { AgentRunContext, AutomationResult } from "./agent-run-registry.types.js";

export const CRON_RUN_ENDED_ERROR = "cron run has ended; inspect the result in its run record";

export function readAutomationCreationPlans(
  runId: string | undefined,
): NonNullable<AgentRunContext["automationCreationPlans"]> | undefined {
  const context = runId ? getAgentRunContext(runId) : undefined;
  if (!context) {
    return undefined;
  }
  context.automationCreationPlans ??= { pending: new Map() };
  return context.automationCreationPlans;
}

export function readRunningCronJobId(runId: string | undefined): string | undefined {
  const runs = runId ? getAgentRunContext(runId)?.cronRunsByJobId : undefined;
  return runs?.size === 1 ? runs.keys().next().value : undefined;
}

export function readCronReport(runId: string | undefined): AgentRunContext["cronReport"] {
  return runId ? getAgentRunContext(runId)?.cronReport : undefined;
}

export function withdrawCronReport(runId: string | undefined): void {
  const report = readCronReport(runId);
  if (report) {
    report.withdrawn = true;
  }
}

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

export function readSameChatAutomationCompletionKey(runId: string | undefined): string | undefined {
  const invocations = runId ? getAgentRunContext(runId)?.cronRunsByJobId : undefined;
  if (!invocations?.size) {
    return undefined;
  }
  for (const invocation of invocations.values()) {
    if (invocation.sameChatCompletionIdempotencyKey) {
      return invocation.sameChatCompletionIdempotencyKey;
    }
  }
  return undefined;
}

export function hasMeaningfulAutomationResult(runId: string | undefined): boolean {
  const invocations = runId ? getAgentRunContext(runId)?.cronRunsByJobId : undefined;
  return [...(invocations?.values() ?? [])].some(
    (invocation) => invocation.result !== undefined && invocation.result.outcome !== "no_change",
  );
}

export function recordCronNextCheckProposal(runId: string, jobId: string, delayMs: number): void {
  const context = getAgentRunContext(runId);
  const cronRun = context?.cronRunsByJobId?.get(jobId);
  if (!cronRun || !hasAgentRunContextExecutionOwner(runId)) {
    throw new Error("cron next_check is only available to the currently running job");
  }
  if (!cronRun.nextCheckEnabled) {
    throw new Error("cron next_check requires pacing or a one-shot session continuation");
  }
  cronRun.nextCheckMs = delayMs;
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
): (result: unknown, checks?: unknown) => AutomationResult {
  const run = getAgentRunContext(runId)?.cronRunsByJobId?.get(jobId);
  const assertCurrent = createAutomationRunGuard(runId, jobId);
  return (result, checks) => {
    assertCurrent();
    if (!run) {
      throw new Error("record_result is only available to the currently running automation");
    }
    const normalized = parseAutomationResult(result);
    if (checks !== undefined && !isAutomationChecks(checks)) {
      throw new ToolInputError(
        "Use a unique id and either requestRepair or verified for each check.",
      );
    }
    if (run.result) {
      if (isDeepStrictEqual(normalized, run.result) && isDeepStrictEqual(checks, run.checks)) {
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
    run.checks = checks;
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
