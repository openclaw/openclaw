import { onAgentEventForRun } from "../infra/agent-events.js";

export type AgentRunApprovalWait = {
  pending: boolean;
  readonly humanApprovalPending: boolean;
  pausedMs: number;
  onChange?: (pending: boolean) => void;
  dispose: () => void;
};

export function observeAgentRunApprovalWait(params: {
  runId?: string;
  sessionId?: string;
}): AgentRunApprovalWait {
  const approvals = new Set<string>();
  const policyWaits = new Set<string>();
  let pausedAtMs = 0;
  let completedPausedMs = 0;
  let unsubscribe = () => {};
  const state: AgentRunApprovalWait = {
    pending: false,
    get humanApprovalPending() {
      return approvals.size > 0;
    },
    get pausedMs() {
      return completedPausedMs + (state.pending ? performance.now() - pausedAtMs : 0);
    },
    dispose: () => {
      unsubscribe();
      state.onChange = undefined;
    },
  };
  if (!params.runId) {
    return state;
  }
  unsubscribe = onAgentEventForRun(params.runId, (event) => {
    if (
      event.stream !== "lifecycle" ||
      (params.sessionId && event.sessionId && event.sessionId !== params.sessionId)
    ) {
      return;
    }
    if (event.data.phase === "waiting-approval" || event.data.phase === "approval-resolved") {
      const approvalId = event.data.approvalId;
      if (typeof approvalId !== "string" || !approvalId) {
        return;
      }
      if (event.data.phase === "waiting-approval") {
        approvals.add(approvalId);
      } else {
        approvals.delete(approvalId);
      }
    } else if (event.data.phase === "waiting-policy" || event.data.phase === "policy-resolved") {
      const policyWaitId = event.data.policyEvaluationId;
      if (typeof policyWaitId !== "string" || !policyWaitId) {
        return;
      }
      if (event.data.phase === "waiting-policy") {
        policyWaits.add(policyWaitId);
      } else {
        policyWaits.delete(policyWaitId);
      }
    } else {
      return;
    }
    const pending = approvals.size > 0 || policyWaits.size > 0;
    if (pending === state.pending) {
      return;
    }
    if (pending) {
      pausedAtMs = performance.now();
    } else {
      completedPausedMs += performance.now() - pausedAtMs;
    }
    state.pending = pending;
    state.onChange?.(pending);
  });
  return state;
}
