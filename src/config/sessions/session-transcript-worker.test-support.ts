import {
  historyLane,
  type SessionHistoryWorkerLane,
} from "./session-transcript-worker-resources.js";

export function isSessionHistoryWorkerCold(lane: SessionHistoryWorkerLane = historyLane): boolean {
  return lane.pending === 0 && !lane.native;
}
