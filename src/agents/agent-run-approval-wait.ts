import { onAgentEventForRun } from "../infra/agent-events.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import { notifyListeners } from "../shared/listeners.js";

export type AgentRunApprovalWait = {
  pending: boolean;
  pausedMs: number;
  onChange?: (pending: boolean) => void;
  dispose: () => void;
};

/**
 * Total time one observer stays paused for questions to a person. Each question
 * also expires on its own timeout; this bounds repeated or forgotten questions.
 */
export const MAX_AGENT_RUN_PERSON_WAIT_PAUSE_MS = 4 * 60 * 60 * 1_000;

type PersonWaitEvent = { sessionId?: string; waitId: symbol; waiting: boolean };
// Question owners and run-clock observers can load from separate production bundles.
const personWaitListeners = resolveGlobalMap<string, Set<(event: PersonWaitEvent) => void>>(
  Symbol.for("openclaw.agentRunPersonWaitListeners"),
);

/** Pauses the run clock, like a pending approval, while the run waits on a person's answer. */
export function beginAgentRunPersonWait(params: { runId: string; sessionId?: string }) {
  const waitId = Symbol("agent-run-person-wait");
  // A failing run-clock observer must not fail the question that asked.
  const publish = (waiting: boolean) =>
    notifyListeners([...(personWaitListeners.get(params.runId) ?? [])], {
      sessionId: params.sessionId,
      waitId,
      waiting,
    });
  publish(true);
  let open = true;
  return () => {
    if (open) {
      open = false;
      publish(false);
    }
  };
}

export function observeAgentRunApprovalWait(params: {
  runId?: string;
  sessionId?: string;
}): AgentRunApprovalWait {
  const approvals = new Set<string>();
  const personWaits = new Set<symbol>();
  let personWaitBudgetMs = MAX_AGENT_RUN_PERSON_WAIT_PAUSE_MS;
  let personWaitStartedAtMs = 0;
  let personWaitCapTimer: ReturnType<typeof setTimeout> | undefined;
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
      clearTimeout(personWaitCapTimer);
      state.onChange = undefined;
    },
  };
  if (!params.runId) {
    return state;
  }
  const { runId } = params;
  const isForeignSession = (sessionId: string | undefined) =>
    Boolean(params.sessionId && sessionId && sessionId !== params.sessionId);
  const refresh = () => {
    const pending = approvals.size > 0 || (personWaits.size > 0 && personWaitBudgetMs > 0);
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
  };
  const onPersonWait = ({ sessionId, waitId, waiting }: PersonWaitEvent) => {
    if (isForeignSession(sessionId)) {
      return;
    }
    const wasWaiting = personWaits.size > 0;
    if (waiting) {
      personWaits.add(waitId);
    } else {
      personWaits.delete(waitId);
    }
    if (!wasWaiting && personWaits.size > 0 && personWaitBudgetMs > 0) {
      personWaitStartedAtMs = performance.now();
      personWaitCapTimer = setTimeout(() => {
        personWaitCapTimer = undefined;
        personWaitBudgetMs = 0;
        refresh();
      }, personWaitBudgetMs);
    } else if (wasWaiting && personWaits.size === 0 && personWaitCapTimer) {
      clearTimeout(personWaitCapTimer);
      personWaitCapTimer = undefined;
      personWaitBudgetMs -= performance.now() - personWaitStartedAtMs;
    }
    refresh();
  };
  const listeners = personWaitListeners.get(runId) ?? new Set();
  personWaitListeners.set(runId, listeners);
  listeners.add(onPersonWait);
  // Lifecycle facts pause scheduling only; the original admitted run retains all authority.
  const unsubscribeApprovals = onAgentEventForRun(runId, (event) => {
    if (event.stream !== "lifecycle" || isForeignSession(event.sessionId)) {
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
    refresh();
  });
  unsubscribe = () => {
    unsubscribeApprovals();
    listeners.delete(onPersonWait);
    if (listeners.size === 0 && personWaitListeners.get(runId) === listeners) {
      personWaitListeners.delete(runId);
    }
  };
  return state;
}
