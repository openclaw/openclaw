export {
  isSessionAwaitingResult,
  isSessionRunStateActive,
  isSessionTurnOpen,
  isSessionWorking,
  isUnfinishedSubagent,
} from "../../../src/shared/session-run-state.js";

export function isSessionRunVisuallyActive(active: boolean, phase?: string): boolean {
  return active && phase !== "finishing" && phase !== "answer";
}
