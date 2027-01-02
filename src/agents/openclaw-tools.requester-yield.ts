import type { InternalFollowupRun } from "../auto-reply/reply/queue/types.js";
import type { ScheduledToolTargets } from "../cron/execution-context-registry.js";
import { captureExecRequestOwners, matchesExecRequestTurn } from "../infra/exec-request-context.js";
import {
  claimInitialUserInputAcknowledgmentGate,
  claimSteeredUserInputAcknowledgmentGate,
} from "../sessions/reply-operation-steered-input.js";
import { getSessionControllerEntryForOperation } from "../sessions/session-controller.identity.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import {
  isCronRunSessionKey,
  isCronSessionKey,
  isSubagentSessionKey,
} from "../sessions/session-key-utils.js";
import { isInternalMessageChannel } from "../utils/message-channel.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-context.js";
import {
  listRunningSessions,
  listUnclaimedExecExits,
  type ProcessSession,
} from "./bash-process-registry.js";
import { resolveProcessToolScopeKey } from "./bash-process-scope.js";
import { awaitExecsForYield, listYieldAwaitableExecs } from "./bash-tools.exec-notify.js";
import { bindRequesterYieldCronAuthority } from "./cron-creator-authority-context.js";
import { DEFAULT_CONTEXT_TOKENS } from "./defaults.js";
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

function needsInitialChannelReply(source: InternalFollowupRun | undefined): boolean {
  return (
    source?.run.terminalReplyExpectation === "required" &&
    !isInternalMessageChannel(
      source.recoveryRoute?.channel ?? source.originatingChannel ?? source.run.messageProvider,
    )
  );
}

export function createRequesterAcknowledgmentGate(params: {
  requesterSessionKey?: string;
  requesterTurnRunId?: string;
  swarmCollector?: boolean;
  scheduledToolTargets?: Pick<ScheduledToolTargets, "placement">;
}) {
  const runId = params.requesterTurnRunId;
  if (
    !runId ||
    params.swarmCollector === true ||
    isSubagentSessionKey(params.requesterSessionKey) ||
    isSchedulerOwnedRequesterYield(params)
  ) {
    return undefined;
  }
  return (waitingForChild: boolean) => {
    const operation = findSessionControllerOperationByRunId(runId);
    const steered = claimSteeredUserInputAcknowledgmentGate(operation);
    if (steered || !operation || !waitingForChild) {
      return steered;
    }
    const turn = getSessionControllerEntryForOperation(operation).mailbox?.claim;
    if (
      turn?.operation === operation &&
      turn.inputs.some((input) => input.fromPerson && needsInitialChannelReply(input.source))
    ) {
      return claimInitialUserInputAcknowledgmentGate(operation);
    }
    return undefined;
  };
}

type YieldCompletionClaim = (
  intent?: SessionsYieldIntent,
) => SessionsYieldClaimResult | Promise<SessionsYieldClaimResult>;

export function createRequesterYieldCallback(params: {
  requesterSessionKey?: string;
  requesterAgentId: string;
  requesterTurnRunId?: string;
  sessionId?: string;
  processScopeKey?: string;
  swarmCollector?: boolean;
  oneShotCliRun?: boolean;
  abortSignal?: AbortSignal;
  modelContextWindowTokens?: number;
  pluginExecutionAuthority?: AdmittedRunOperatorAuthority;
  scheduledToolTargets?: Pick<ScheduledToolTargets, "placement">;
  claimYieldCompletion?: () => SessionsYieldRuntimeClaim | Promise<SessionsYieldRuntimeClaim>;
}): YieldCompletionClaim | undefined {
  const participationCeiling = params.pluginExecutionAuthority?.participationCeiling;
  if (params.swarmCollector === true) {
    return () => ({ error: SWARM_COLLECTOR_YIELD_UNSUPPORTED_ERROR });
  }
  const requesterSessionKey = params.requesterSessionKey?.trim() || undefined;
  const requesterChat = requesterSessionKey
    ? { agentId: params.requesterAgentId, sessionKey: requesterSessionKey }
    : undefined;
  const runId = params.requesterTurnRunId;
  const listChildren = async (key: string, excludeRequesterTurnRunId?: string) => {
    const { listUnsettledRequesterChildren } =
      await import("./subagents/registry/subagent-registry.js");
    return listUnsettledRequesterChildren({
      requesterSessionKey: key,
      requesterAgentId: params.requesterAgentId,
      excludeRequesterTurnRunId,
    });
  };
  if (!participationCeiling && isSchedulerOwnedRequesterYield(params)) {
    return async () => {
      const execs = listYieldAwaitableExecs(requesterChat);
      if (execs.length > 0) {
        await awaitExecsForYield(execs);
        return isCronRunSessionKey(requesterSessionKey)
          ? { resumesInPlace: true }
          : { execWakeArmed: true };
      }
      const claim = await params.claimYieldCompletion?.();
      return claim === true ||
        (claim && claim.pendingChildren.length > 0) ||
        !requesterSessionKey ||
        (await listChildren(requesterSessionKey)).length > 0
        ? { schedulerOwned: true }
        : false;
    };
  }
  if (!params.claimYieldCompletion && !requesterSessionKey) {
    return undefined;
  }
  const wakeOwners = captureExecRequestOwners({ runId, sessionId: params.sessionId });
  const withCronAuthority = bindRequesterYieldCronAuthority(params.requesterTurnRunId);
  const processScopeKey = resolveProcessToolScopeKey({
    scopeKey: params.processScopeKey,
    sessionKey: params.requesterSessionKey,
    agentId: params.requesterAgentId,
  });
  const claimCompletion: YieldCompletionClaim = async (intent) => {
    if (params.oneShotCliRun && processScopeKey) {
      const jobs = await import("./embedded-agent-runner/run/attempt-run-jobs.js");
      const sent: string[] = [];
      const acknowledge = await jobs.deliverRunJobResults({
        scopeKey: processScopeKey,
        signal: params.abortSignal ?? new AbortController().signal,
        watchdogAttempt: undefined,
        contextWindowTokens: () => params.modelContextWindowTokens ?? DEFAULT_CONTEXT_TOKENS,
        context: { ...requesterChat, sessionId: params.sessionId, runId },
        send: async ({ content }) => void sent.push(content),
      });
      if (acknowledge) {
        return { exitedExecs: [{ text: sent.join("\n"), details: {}, acknowledge }] };
      }
    }
    const runtimeClaim = participationCeiling
      ? false
      : ((await params.claimYieldCompletion?.()) ?? false);
    let completionClaimed = runtimeClaim === true;
    let pendingWork = false;
    if (requesterChat && runId) {
      const { markRequesterTurnYielded, claimSubagentYield } =
        await import("./subagents/registry/subagent-registry.js");
      const collectExits = async (exited: ProcessSession[]) => {
        const { collectFinishedProcess } = await import("./bash-tools.process.js");
        return {
          exitedExecs: exited.map((session) => collectFinishedProcess(session, requesterChat)),
        };
      };
      if (!participationCeiling && isSubagentSessionKey(requesterSessionKey)) {
        const exited = listUnclaimedExecExits(requesterChat, processScopeKey).filter(
          (session) =>
            session.exitWakeAfterYield &&
            matchesExecRequestTurn({ runId: session.startedByRunId }, { runId }),
        );
        if (exited.length > 0) {
          return collectExits(exited);
        }
      }
      const markYielded = () =>
        markRequesterTurnYielded({
          requesterSessionKey: requesterChat.sessionKey,
          requesterAgentId: requesterChat.agentId,
          requesterTurnRunId: runId,
        });
      const marked = await (withCronAuthority ? withCronAuthority(markYielded) : markYielded());
      completionClaimed ||= marked > 0;
      if (participationCeiling) {
        return completionClaimed;
      }
      const claim = await claimSubagentYield({
        runId,
        ...requesterChat,
        waitForMessage: intent?.waitFor === "message" && !completionClaimed,
        acknowledgment: intent?.acknowledgment,
        hasPendingWork: () =>
          !completionClaimed &&
          (listRunningSessions().some((session) => session.scopeKey === processScopeKey) ||
            listUnclaimedExecExits(requesterChat, processScopeKey).length > 0),
      });
      if (typeof claim === "object") {
        return claim;
      }
      pendingWork = claim === "pending-work";
      completionClaimed ||= claim === "task-children-pending";
      if (pendingWork) {
        const exited = listUnclaimedExecExits(requesterChat, processScopeKey);
        if (exited.length > 0) {
          return collectExits(exited);
        }
      }
    } else if (participationCeiling) {
      return false;
    }
    const execs = listYieldAwaitableExecs(requesterChat);
    if (execs.length > 0) {
      await awaitExecsForYield(execs, runId, wakeOwners);
      if (pendingWork && requesterChat && runId && intent?.waitFor && intent.acknowledgment) {
        const { claimSubagentYield } = await import("./subagents/registry/subagent-registry.js");
        const claim = await claimSubagentYield({
          runId,
          ...requesterChat,
          waitForMessage: true,
          commandsAwaited: true,
          acknowledgment: intent.acknowledgment,
          hasPendingWork: () => false,
        });
        if (typeof claim === "object" && claim.messageWaitRegistered) {
          return { execWakeArmed: true, questionRegistered: true };
        }
      }
      return completionClaimed
        ? { execWakeArmed: true, childCompletionClaimed: true }
        : { execWakeArmed: true };
    }
    if (completionClaimed) {
      return true;
    }
    if (pendingWork) {
      return {
        error:
          "Background exec is still running in this subagent session, and its exit cannot resume this run. Use process to poll and collect it before yielding.",
      };
    }
    const pendingChildren =
      typeof runtimeClaim === "object" ? [...runtimeClaim.pendingChildren] : [];
    if (requesterSessionKey) {
      pendingChildren.push(...(await listChildren(requesterSessionKey, runId)));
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
