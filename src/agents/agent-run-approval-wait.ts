import { emitAgentEvent, onAgentEventForRun } from "../infra/agent-events.js";

/**
 * Marks the run as waiting for the user's approval while `wait` runs, however it ends.
 * Observers pause the run's timeout and release its local model meanwhile.
 */
export async function waitForAgentRunApproval<T>(
  params: {
    runId?: string;
    sessionKey?: string;
    sessionId?: string;
    approvalId: string;
    toolCallId?: string;
  },
  wait: () => Promise<T>,
): Promise<T> {
  const { runId } = params;
  const emit = (phase: "waiting-approval" | "approval-resolved") => {
    if (runId) {
      emitAgentEvent({
        runId,
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        stream: "lifecycle",
        data: { phase, approvalId: params.approvalId, toolCallId: params.toolCallId },
      });
    }
  };
  emit("waiting-approval");
  try {
    return await wait();
  } finally {
    emit("approval-resolved");
  }
}

export type AgentRunApprovalWait = {
  pending: boolean;
  pausedMs: number;
  onChange?: (pending: boolean) => void;
  dispose: () => void;
};

export function observeAgentRunApprovalWait(params: {
  runId?: string;
  sessionId?: string;
}): AgentRunApprovalWait {
  const approvals = new Set<string>();
  let pausedAtMs = 0;
  let completedPausedMs = 0;
  let unsubscribe = () => {};
  const state: AgentRunApprovalWait = {
    pending: false,
    // Include an open interval so each exec/wait can take its own baseline;
    // time spent parked before that call never becomes execution credit.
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
  // Lifecycle facts pause scheduling only; the original admitted run retains all authority.
  unsubscribe = onAgentEventForRun(params.runId, (event) => {
    if (
      event.stream !== "lifecycle" ||
      (params.sessionId && event.sessionId && event.sessionId !== params.sessionId)
    ) {
      return;
    }
    const approvalId = event.data.approvalId;
    if (typeof approvalId !== "string" || !approvalId) {
      return;
    }
    if (event.data.phase === "waiting-approval") {
      approvals.add(approvalId);
    } else if (event.data.phase === "approval-resolved") {
      approvals.delete(approvalId);
    } else {
      return;
    }
    const pending = approvals.size > 0;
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
