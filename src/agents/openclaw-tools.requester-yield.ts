import type { ScheduledToolTargets } from "../cron/execution-context-registry.js";
import { isCronRunSessionKey, isCronSessionKey } from "../sessions/session-key-utils.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-context.js";
import { listFinishedSessions, listRunningSessions } from "./bash-process-registry.js";
import { resolveProcessToolScopeKey } from "./bash-process-scope.js";
import { awaitExecsForYield, listYieldAwaitableExecs } from "./bash-tools.exec-notify.js";
import { bindRequesterYieldCronAuthority } from "./cron-creator-authority-context.js";
import type {
  SessionsYieldClaimResult,
  SessionsYieldIntent,
  SessionsYieldRuntimeClaim,
} from "./tools/sessions-yield-tool.js";

const SWARM_COLLECTOR_YIELD_UNSUPPORTED_ERROR =
  "Collector runs cannot use sessions_yield because their results are collected explicitly instead of announced. Finish this turn so the collected result is recorded for whoever waits on this run.";

/** Automation turns end on yield; the scheduler, not a requester continuation, owns child output. */
export function isSchedulerOwnedRequesterYield(params: {
  requesterSessionKey?: string;
  scheduledToolTargets?: Pick<ScheduledToolTargets, "placement">;
}): boolean {
  return (
    isCronSessionKey(params.requesterSessionKey) ||
    params.scheduledToolTargets?.placement !== undefined
  );
}

type YieldCompletionClaim = (
  intent?: SessionsYieldIntent,
) => SessionsYieldClaimResult | Promise<SessionsYieldClaimResult>;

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
  // A collector result is read by an explicit wait, never delivered by a requester
  // continuation, so a collector yield can only park the run its waiter is blocked
  // on. Reject before any claim source runs so no durable yield intent is recorded.
  if (params.swarmCollector === true) {
    return () => ({ error: SWARM_COLLECTOR_YIELD_UNSUPPORTED_ERROR });
  }
  // The scheduler owns child output and delivery for every automation placement.
  // End the model turn without arming an interactive requester continuation —
  // but only when something can actually resume it. A yield with no pending
  // child, no wake-armed command, and no runtime completion claim is
  // nothing_pending, not scheduler-owned. Participant runs are bounded by the
  // participation ceiling below instead of the scheduler-owned branch.
  if (!participationCeiling && isSchedulerOwnedRequesterYield(params)) {
    const requesterChat = params.requesterSessionKey
      ? { agentId: params.requesterAgentId, sessionKey: params.requesterSessionKey }
      : undefined;
    return async () => {
      // Check wake-armed commands for every placement, not just cron-run.
      const execs = listYieldAwaitableExecs(requesterChat);
      if (execs.length > 0) {
        awaitExecsForYield(execs);
        return isCronRunSessionKey(params.requesterSessionKey)
          ? { resumesInPlace: true }
          : { execWakeArmed: true };
      }
      // Check runtime completion claims (e.g. Codex native children).
      const runtimeClaim = (await params.claimYieldCompletion?.()) ?? false;
      if (runtimeClaim === true) {
        return { schedulerOwned: true };
      }
      // Account for runtime-reported pending children from earlier turns.
      if (typeof runtimeClaim === "object" && runtimeClaim.pendingChildren.length > 0) {
        return { schedulerOwned: true };
      }
      if (!params.requesterSessionKey) {
        return { schedulerOwned: true };
      }
      // Check OpenClaw registry children.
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
  return async (intent) => {
    // Runtime claims are observational. Check them before durable registry state
    // so a runtime failure cannot record a yield that never reaches onYield.
    const runtimeClaim = participationCeiling
      ? false
      : ((await params.claimYieldCompletion?.()) ?? false);
    // The chat's wake-armed commands resume it on exit, bounded by their deadlines.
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
    // A participant only hands off this turn's accepted children. Session-wide
    // runtime wakes, prior turns' children, and message waits have separate owners.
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
        // Owned child or runtime completions resume this session; they are not an
        // inbound continuation, so a message wait would publish a false pause notice.
        waitForMessage: intent?.waitFor === "message" && !completionClaimed,
        acknowledgment: intent?.acknowledgment,
        // Exec completion cannot resume a self-paused task. An independently
        // owned runtime/child completion can, and retains its existing claim.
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
      // Recheck at commit: a command that exited meanwhile already reported its exit.
      const execs = listYieldAwaitableExecs(requesterChat);
      if (execs.length > 0) {
        awaitExecsForYield(execs);
        // The armed exit wake is this turn's continuation; report it so the runner sees it.
        return { execWakeArmed: true };
      }
      if (taskChildrenPending) {
        // Re-pause the adopted task turn: a later child partition's settle adopts
        // it again, and only the final partition's turn announces the completion.
        return { taskChildrenPending: true };
      }
      if (runtimeClaim === true || registryClaimed) {
        return true;
      }
    }
    // This turn owns no claim, but an earlier turn of the same session may still
    // await its children: their completion resumes the session on its own, so
    // report them instead of telling the model the work is finished. The runtime
    // reports its own native children; the registry reports OpenClaw children.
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
}
