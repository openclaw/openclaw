import { listExecSessionsForCancellation } from "../agents/bash-process-registry.js";
import { listSubagentRunsForRequester } from "../agents/subagents/registry/subagent-registry-read.js";
import { isCompetingSessionControllerWorkActive } from "../sessions/session-controller.context.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

export type SessionWorkspaceBlocker = {
  kind: "background-work" | "background-cleanup-unconfirmed" | "child" | "terminal" | "other-run";
  detail: string;
};

export function findSessionWorkspaceBlocker(params: {
  context: Pick<GatewayRequestContext, "terminalSessions">;
  target: { agentId: string; sessionKey: string; storePath: string };
  sessionId: string;
}): SessionWorkspaceBlocker | undefined {
  const identities = [params.target.sessionKey, params.sessionId];
  const process = listExecSessionsForCancellation().find(
    (candidate) =>
      candidate.agentId === params.target.agentId &&
      (candidate.sessionKey === params.target.sessionKey ||
        candidate.scopeKey === params.target.sessionKey) &&
      (!candidate.exited ||
        candidate.finalizing ||
        candidate.cleanupUncertain ||
        candidate.finalizationFailed),
  );
  if (process) {
    if (!process.exited) {
      return {
        kind: "background-work",
        detail: `background exec ${process.id} is still running; poll or kill it`,
      };
    }
    if (process.finalizing) {
      return {
        kind: "background-work",
        detail: `background exec ${process.id} is still cleaning up; poll it until it settles`,
      };
    }
    return {
      kind: "background-cleanup-unconfirmed",
      detail: `background exec ${process.id} could not confirm its cleanup; inspect it with process log`,
    };
  }
  const child = listSubagentRunsForRequester(params.target.sessionKey, {
    requesterAgentId: params.target.agentId,
    requesterStorePath: params.target.storePath,
  }).find(
    (run) =>
      run.execution.endedAt === undefined ||
      run.killReconciliation ||
      run.requesterSettleWake ||
      run.delivery?.status === "pending" ||
      run.delivery?.status === "in_progress",
  );
  if (child) {
    return {
      kind: "child",
      detail: `child ${child.childSessionKey} has not finished or delivered its result`,
    };
  }
  if (
    params.context.terminalSessions?.listAgent({
      kind: "agent",
      agentId: params.target.agentId,
      agentSessionKey: params.target.sessionKey,
      agentSessionId: params.sessionId,
    }).length
  ) {
    return { kind: "terminal", detail: "a terminal is still open for this conversation" };
  }
  if (
    isCompetingSessionControllerWorkActive(
      params.target.storePath,
      identities,
      params.target.agentId,
    ) ||
    isCompetingSessionControllerWorkActive(
      `agent:${params.target.agentId}`,
      identities,
      params.target.agentId,
    )
  ) {
    return { kind: "other-run", detail: "another run of this conversation is still active" };
  }
  return undefined;
}
