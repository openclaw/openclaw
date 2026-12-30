import type {
  SessionRow,
  SessionRunStatus,
} from "../../packages/gateway-protocol/src/schema/sessions-row.js";

type SessionRunState = {
  hasActiveRun?: boolean;
  status?: SessionRunStatus;
};

export function isSessionRunStateActive(state: SessionRunState): boolean {
  if (state.status && state.status !== "queued" && state.status !== "running") {
    return false;
  }
  if (typeof state.hasActiveRun === "boolean") {
    return state.hasActiveRun;
  }
  return state.status === "queued" || state.status === "running";
}

type SessionWaitState = { yieldWaitReasons?: SessionRow["yieldWaitReasons"] | null };

export function isSessionAwaitingResult(state: SessionWaitState): boolean {
  return state.yieldWaitReasons?.some((reason) => reason !== "message") === true;
}

export function isSessionTurnOpen(state: SessionRunState & SessionWaitState): boolean {
  return isSessionRunStateActive(state) || isSessionAwaitingResult(state);
}

export function isSessionWorking(
  state: SessionRunState & { waitingForBackgroundProcess?: boolean },
): boolean {
  return isSessionRunStateActive(state) || state.waitingForBackgroundProcess === true;
}

export function isUnfinishedSubagent(
  row: SessionRunState & { hasActiveSubagentRun?: boolean; subagentRunState?: string },
): boolean {
  return (
    isSessionRunStateActive(row) ||
    row.hasActiveSubagentRun === true ||
    row.subagentRunState === "paused"
  );
}
