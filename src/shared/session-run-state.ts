import type { SessionRunStatus } from "../../packages/gateway-protocol/src/schema/sessions-row.js";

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
