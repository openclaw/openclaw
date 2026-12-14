import { emitAgentEvent, onAgentEventForRun } from "../infra/agent-events.js";

export async function waitForAgentRunApproval<T>(
  params: {
    runId?: string;
    sessionKey?: string;
    sessionId?: string;
    approvalId: string;
    toolCallId?: string;
    waiting?: { command: string; host: string };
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
        data: {
          phase,
          approvalId: params.approvalId,
          toolCallId: params.toolCallId,
          ...(phase === "waiting-approval" ? params.waiting : {}),
        },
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
