import type { ScheduledToolTargets } from "../cron/execution-context-registry.js";
import { claimSteeredUserInputAcknowledgmentGate } from "../sessions/reply-operation-steered-input.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import {
  isCronRunSessionKey,
  isCronSessionKey,
  isSubagentSessionKey,
} from "../sessions/session-key-utils.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-context.js";
import {
  listFinishedSessions,
  listRunningSessions,
  releaseRunJob,
} from "./bash-process-registry.js";
import { resolveProcessToolScopeKey } from "./bash-process-scope.js";
import { awaitExecsForYield, listYieldAwaitableExecs } from "./bash-tools.exec-notify.js";
import { bindRequesterYieldCronAuthority } from "./cron-creator-authority-context.js";
import {
  isRunOwnedResultHandedOff,
  joinRunOwnedChildren,
  type RunOwnedChildResult,
} from "./run-owned-children.js";
import {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  resolveToolResultBudget,
  toolResultFitsBudget,
} from "./tool-result-limits.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import type {
  SessionsYieldClaimResult,
  SessionsYieldIntent,
  SessionsYieldRuntimeClaim,
} from "./tools/sessions-yield-tool.js";

const SWARM_COLLECTOR_YIELD_UNSUPPORTED_ERROR =
  "Collector runs cannot use sessions_yield because their results are collected explicitly instead of announced. Finish this turn so the collected result is recorded for whoever waits on this run.";

export function isSchedulerOwnedRequesterYield(params: {
  requesterSessionKey?: string;
  scheduledToolTargets?: Pick<ScheduledToolTargets, "placement">;
}): boolean {
  return (
    isCronSessionKey(params.requesterSessionKey) ||
    params.scheduledToolTargets?.placement !== undefined
  );
}

export function createRequesterAcknowledgmentGate(params: {
  requesterSessionKey?: string;
  requesterTurnRunId?: string;
  swarmCollector?: boolean;
  scheduledToolTargets?: Pick<ScheduledToolTargets, "placement">;
}): (() => ReturnType<typeof claimSteeredUserInputAcknowledgmentGate>) | undefined {
  const runId = params.requesterTurnRunId;
  if (
    !runId ||
    params.swarmCollector === true ||
    isSubagentSessionKey(params.requesterSessionKey) ||
    isSchedulerOwnedRequesterYield(params)
  ) {
    return undefined;
  }
  return () =>
    claimSteeredUserInputAcknowledgmentGate(findSessionControllerOperationByRunId(runId));
}

const YIELD_RESULT_RESERVE = " ".repeat(800);
const TRUNCATED = "[earlier output omitted to fit]\n";
type ExitedExec = { text: string; details: object; acknowledge: () => void };

type YieldCompletionClaim = (
  intent?: SessionsYieldIntent,
) => SessionsYieldClaimResult | Promise<SessionsYieldClaimResult>;

export function createRunOwnedYieldClaim(params?: {
  agentSessionKey?: string;
  agentId?: string;
  processScopeKey?: string;
  abortSignal?: AbortSignal;
  modelContextWindowTokens?: number;
  fallback?: YieldCompletionClaim;
}): YieldCompletionClaim {
  return async (intent) => {
    const { operationalRunInstance: run, watchdogAttempt } = getGatewayToolCallerIdentity() ?? {};
    const { collectFinishedProcess, waitForRunJobs } = await import("./bash-tools.process.js");
    const wait = { signal: params?.abortSignal, watchdogAttempt };
    const scopeKey = resolveProcessToolScopeKey({
      scopeKey: params?.processScopeKey,
      sessionKey: params?.agentSessionKey,
      agentId: params?.agentId,
    });
    const [joined, jobs] = await Promise.all([
      joinRunOwnedChildren({ run, ...wait }),
      scopeKey ? waitForRunJobs(scopeKey, wait, true) : [],
    ]);
    const reader = { agentId: params?.agentId, sessionKey: params?.agentSessionKey };
    const fresh = joined && {
      ...joined,
      children: joined.children.filter((child) => !isRunOwnedResultHandedOff(child.runId)),
    };
    const execs = jobs.flatMap((session) => {
      if (isRunOwnedResultHandedOff(`job:${session.id}`)) {
        return [];
      }
      const { text, details, acknowledge } = collectFinishedProcess(session, reader);
      return [
        {
          text,
          details,
          acknowledge: () => {
            acknowledge();
            releaseRunJob(session);
          },
        },
      ];
    });
    const budget = resolveToolResultBudget(params?.modelContextWindowTokens) ?? {
      maxChars: DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
      maxContextChars: Number.POSITIVE_INFINITY,
    };
    const fitsWith = (children: readonly RunOwnedChildResult[], batch: readonly ExitedExec[]) =>
      toolResultFitsBudget(
        YIELD_RESULT_RESERVE +
          JSON.stringify({
            children,
            results: batch.map((exec) => ({ ...exec.details, output: exec.text })),
          }),
        budget,
      );
    const shrink = (text: string, fits: (text: string) => boolean) => {
      let kept = text;
      while (kept.length > 200 && !fits(`${TRUNCATED}${kept}`)) {
        kept = kept.slice(Math.ceil(kept.length / 2));
      }
      return kept === text ? text : `${TRUNCATED}${kept}`;
    };
    const delivered: RunOwnedChildResult[] = [];
    const children: RunOwnedChildResult[] = [];
    const batch: ExitedExec[] = [];
    let full = false;
    for (const child of fresh?.children ?? []) {
      if (!fitsWith([...children, child], batch)) {
        full = children.length > 0;
        if (full) {
          break;
        }
        const result = shrink(child.result, (text) => fitsWith([{ ...child, result: text }], []));
        children.push({ ...child, result });
        delivered.push(child);
        full = true;
        break;
      }
      children.push(child);
      delivered.push(child);
    }
    for (const exec of full ? [] : execs) {
      if (!fitsWith(children, [...batch, exec])) {
        if (children.length > 0 || batch.length > 0) {
          break;
        }
        batch.push({
          ...exec,
          text: shrink(exec.text, (text) => fitsWith([], [{ ...exec, text }])),
        });
        break;
      }
      batch.push(exec);
    }
    return children.length > 0 || batch.length > 0
      ? {
          settledInTurn: {
            children,
            tainted: fresh?.taints(delivered) ?? false,
            acknowledge: () => joined?.acknowledge(delivered),
            execs: batch,
          },
        }
      : ((await params?.fallback?.(intent)) ?? false);
  };
}

export function createRequesterYieldCallback(params: {
  requesterSessionKey?: string;
  requesterAgentId: string;
  requesterTurnRunId?: string;
  processScopeKey?: string;
  swarmCollector?: boolean;
  pluginExecutionAuthority?: AdmittedRunOperatorAuthority;
  scheduledToolTargets?: Pick<ScheduledToolTargets, "placement">;
  claimYieldCompletion?: () => SessionsYieldRuntimeClaim | Promise<SessionsYieldRuntimeClaim>;
}): YieldCompletionClaim | undefined {
  const participationCeiling = params.pluginExecutionAuthority?.participationCeiling;
  if (params.swarmCollector === true) {
    return () => ({ error: SWARM_COLLECTOR_YIELD_UNSUPPORTED_ERROR });
  }
  if (!participationCeiling && isSchedulerOwnedRequesterYield(params)) {
    const requesterChat = params.requesterSessionKey
      ? { agentId: params.requesterAgentId, sessionKey: params.requesterSessionKey }
      : undefined;
    return async () => {
      const execs = listYieldAwaitableExecs(requesterChat);
      if (execs.length > 0) {
        await awaitExecsForYield(execs);
        return isCronRunSessionKey(params.requesterSessionKey)
          ? { resumesInPlace: true }
          : { execWakeArmed: true };
      }
      const runtimeClaim = (await params.claimYieldCompletion?.()) ?? false;
      if (runtimeClaim === true) {
        return { schedulerOwned: true };
      }
      if (typeof runtimeClaim === "object" && runtimeClaim.pendingChildren.length > 0) {
        return { schedulerOwned: true };
      }
      if (!params.requesterSessionKey) {
        return { schedulerOwned: true };
      }
      const { listUnsettledRequesterChildren } =
        await import("./subagents/registry/subagent-registry.js");
      const pendingChildren = await listUnsettledRequesterChildren({
        requesterSessionKey: params.requesterSessionKey,
        requesterAgentId: params.requesterAgentId,
      });
      if (pendingChildren.length > 0) {
        return { schedulerOwned: true };
      }
      return false;
    };
  }
  const requesterSessionKey = params.requesterSessionKey?.trim() || undefined;
  const requesterChat = requesterSessionKey
    ? { agentId: params.requesterAgentId, sessionKey: requesterSessionKey }
    : undefined;
  const hasRegistryClaim = Boolean(requesterSessionKey && params.requesterTurnRunId);
  if (!params.claimYieldCompletion && !requesterSessionKey) {
    return undefined;
  }
  const withCronAuthority = bindRequesterYieldCronAuthority(params.requesterTurnRunId);
  const processScopeKey = resolveProcessToolScopeKey({
    scopeKey: params.processScopeKey,
    sessionKey: params.requesterSessionKey,
    agentId: params.requesterAgentId,
  });
  const hasRunningExec = () =>
    listRunningSessions().some((session) => session.scopeKey === processScopeKey);
  const listUncollectedExits = () =>
    listFinishedSessions().filter(
      (session) => session.scopeKey === processScopeKey && session.terminalPollObserved !== true,
    );
  const claimCompletion: YieldCompletionClaim = async (intent) => {
    const runtimeClaim = participationCeiling
      ? false
      : ((await params.claimYieldCompletion?.()) ?? false);
    const runtimeClaimed =
      runtimeClaim === true ||
      (!participationCeiling && listYieldAwaitableExecs(requesterChat).length > 0);
    let registryClaimed = false;
    if (hasRegistryClaim) {
      const { markRequesterTurnYielded } =
        await import("./subagents/registry/subagent-registry.js");
      const markYielded = () =>
        markRequesterTurnYielded({
          requesterSessionKey: params.requesterSessionKey as string,
          requesterAgentId: params.requesterAgentId,
          requesterTurnRunId: params.requesterTurnRunId as string,
        });
      registryClaimed =
        (await (withCronAuthority ? withCronAuthority(markYielded) : markYielded())) > 0;
    }
    if (participationCeiling) {
      return registryClaimed;
    }
    const completionClaimed = runtimeClaimed || registryClaimed;
    let taskChildrenPending = false;
    if (requesterSessionKey && params.requesterTurnRunId) {
      const { claimSubagentYield } = await import("./subagents/registry/subagent-registry.js");
      const claim = await claimSubagentYield({
        runId: params.requesterTurnRunId,
        sessionKey: requesterSessionKey,
        agentId: params.requesterAgentId,
        waitForMessage: intent?.waitFor === "message" && !completionClaimed,
        acknowledgment: intent?.acknowledgment,
        hasPendingWork: () =>
          !completionClaimed && (hasRunningExec() || listUncollectedExits().length > 0),
      });
      if (claim === "pending-work") {
        const exited = hasRunningExec() ? [] : listUncollectedExits();
        if (exited.length > 0) {
          const { collectFinishedProcess } = await import("./bash-tools.process.js");
          const reader = { agentId: params.requesterAgentId, sessionKey: requesterSessionKey };
          return {
            exitedExecs: exited.map((session) => collectFinishedProcess(session, reader)),
          };
        }
        return {
          error:
            "Background exec is still running in this subagent session, and its exit cannot resume this run. Use process to poll and collect it before yielding.",
        };
      }
      taskChildrenPending = claim === "task-children-pending";
      if (claim !== "task-children-pending" && claim !== "nothing-pending") {
        return claim;
      }
    }
    if (completionClaimed || taskChildrenPending) {
      const execs = listYieldAwaitableExecs(requesterChat);
      if (execs.length > 0) {
        await awaitExecsForYield(execs, params.requesterTurnRunId);
        return { execWakeArmed: true };
      }
      if (taskChildrenPending || runtimeClaim === true || registryClaimed) {
        return true;
      }
    }
    const pendingChildren =
      typeof runtimeClaim === "object" ? [...runtimeClaim.pendingChildren] : [];
    if (requesterSessionKey) {
      const { listUnsettledRequesterChildren } =
        await import("./subagents/registry/subagent-registry.js");
      pendingChildren.push(
        ...(await listUnsettledRequesterChildren({
          requesterSessionKey,
          requesterAgentId: params.requesterAgentId,
          excludeRequesterTurnRunId: params.requesterTurnRunId,
        })),
      );
    }
    return pendingChildren.length > 0 ? { pendingChildren } : false;
  };
  return async (intent) => {
    const result = await claimCompletion(intent);
    if (
      requesterSessionKey &&
      (result === true ||
        (typeof result === "object" && ("pendingChildren" in result || "execWakeArmed" in result)))
    ) {
      void import("./subagents/registry/subagent-registry-typing.js")
        .then(({ startRequesterWaitTypingSafely }) =>
          startRequesterWaitTypingSafely({
            requesterSessionKey,
            requesterAgentId: params.requesterAgentId,
          }),
        )
        .catch(() => {});
    }
    return result;
  };
}
