import { getLaneGroup } from "./command-queue.capacity-groups.js";
import { publishLaneConfiguration } from "./command-queue.js";
import { getQueueState } from "./command-queue.state.js";
import type { CommandLaneSnapshot } from "./command-queue.types.js";
import { CommandLane } from "./lanes.js";

const BACKGROUND_WORK_GROUP = "background-work";
const BACKGROUND_WORK_MAX_CONCURRENT = 3;

/**
 * Returns the background lane for an owner. An owner runs one task at a time unless `concurrent`
 * lets its tasks use the whole background budget (independent interactive requests).
 */
export function getBackgroundOwnerLane(owner: string, options: { concurrent?: true } = {}): string {
  const lane = `${CommandLane.Background}:${owner}`;
  const maxConcurrent = options.concurrent ? BACKGROUND_WORK_MAX_CONCURRENT : 1;
  if (getLaneGroup(lane)) {
    if ((getQueueState().lanes.get(lane)?.maxConcurrent ?? 1) !== maxConcurrent) {
      throw new Error(`Background owner ${owner} is already registered with different concurrency`);
    }
  } else {
    const group = getQueueState().laneGroups.get(BACKGROUND_WORK_GROUP);
    publishLaneConfiguration({
      lanes: { [lane]: maxConcurrent },
      groups: {
        [BACKGROUND_WORK_GROUP]: {
          budget: BACKGROUND_WORK_MAX_CONCURRENT,
          members: [...(group?.members ?? []), lane],
        },
      },
    });
  }
  return lane;
}

export function isBackgroundWorkLane(lane: string): boolean {
  return getLaneGroup(lane)?.group === BACKGROUND_WORK_GROUP;
}

export function getBackgroundWorkSnapshot(): CommandLaneSnapshot {
  const { lanes, laneGroups } = getQueueState();
  const group = laneGroups.get(BACKGROUND_WORK_GROUP);
  const snapshot: CommandLaneSnapshot = {
    lane: CommandLane.Background,
    activeCount: 0,
    queuedCount: 0,
    maxConcurrent: BACKGROUND_WORK_MAX_CONCURRENT,
    draining: false,
    generation: 0,
    blockedBy: null,
  };
  for (const lane of group?.members ?? []) {
    const state = lanes.get(lane);
    if (!state) {
      continue;
    }
    const activeCount = state.activeTasks.size;
    snapshot.activeCount += activeCount;
    snapshot.queuedCount += state.queue.length;
    snapshot.draining ||= state.draining;
    snapshot.generation = Math.max(snapshot.generation, state.generation);
    if (state.queue.length > 0 && activeCount >= state.maxConcurrent) {
      snapshot.blockedBy = "lane";
    }
  }
  if (snapshot.activeCount >= BACKGROUND_WORK_MAX_CONCURRENT) {
    snapshot.blockedBy = "group-budget";
  }
  return snapshot;
}
