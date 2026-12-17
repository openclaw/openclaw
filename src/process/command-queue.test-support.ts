import { resetGatewayWorkAdmission } from "./gateway-work-admission.js";

type QueueEntryNode = {
  next?: QueueEntryNode;
  clearPendingWaitTimer?: () => void;
};

type QueueFifoShape = {
  head?: QueueEntryNode;
};

type LaneStateShape = {
  queue?: {
    foreground?: QueueFifoShape;
    normal?: QueueFifoShape;
    background?: QueueFifoShape;
  };
};

type CommandQueueStateShape = {
  lanes: Map<unknown, unknown>;
  nextTaskId: number;
  nextQueueSequence?: number;
  laneGroups?: Map<unknown, unknown>;
  laneGroupByLane?: Map<unknown, unknown>;
};

export function resetCommandQueueStateForTest(): void {
  resetGatewayWorkAdmission();
  const key = Symbol.for("openclaw.commandQueueState");
  const state = (globalThis as Record<PropertyKey, unknown>)[key] as
    | CommandQueueStateShape
    | undefined;
  if (!state) {
    return;
  }

  for (const lane of state.lanes.values()) {
    const queue = (lane as LaneStateShape | undefined)?.queue;
    for (const fifo of [queue?.foreground, queue?.normal, queue?.background]) {
      for (let node = fifo?.head; node; node = node.next) {
        node.clearPendingWaitTimer?.();
        node.clearPendingWaitTimer = undefined;
      }
    }
  }

  state.lanes.clear();
  state.laneGroups?.clear();
  state.laneGroupByLane?.clear();
  state.nextTaskId = 1;
  state.nextQueueSequence = 1;
}
