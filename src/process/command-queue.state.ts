// Capacity policy reads this state without importing the queue runtime.
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { CommandQueueAdmissionOptions, CommandQueueWait } from "./command-queue.types.js";
import {
  CommandLane,
  CRON_NESTED_LANE_PREFIX,
  SUBAGENT_LANE_PREFIX,
  SWARM_LANE_PREFIX,
} from "./lanes.js";

export function getDefaultLaneConcurrency(lane: string): number {
  if (lane === "restart-recovery") {
    return 4;
  }
  // Per-agent cron lanes are scoped like subagent lanes: each agent keeps its
  // own width, while the shared cron group still bounds the aggregate.
  if (lane.startsWith(CRON_NESTED_LANE_PREFIX)) {
    return getQueueState().lanes.get(CommandLane.CronNested)?.maxConcurrent ?? 1;
  }
  return lane.startsWith(SUBAGENT_LANE_PREFIX) && !lane.startsWith(SWARM_LANE_PREFIX)
    ? (getQueueState().lanes.get(CommandLane.Subagent)?.maxConcurrent ?? 1)
    : 1;
}

export type QueuePriority = -1 | 0 | 1;

const PRIORITY_HEAD_START_MS = 15_000;

export type QueueEntry = CommandQueueWait & {
  startedAt?: number;
  previous?: QueueEntry;
  next?: QueueEntry;
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  /** Monotonic enqueue time; wall-clock corrections must not reorder work. */
  enqueuedAt: number;
  sequence: number;
  priority: QueuePriority;
  warnAfterMs: number;
  taskIdentity?: CommandQueueAdmissionOptions["taskIdentity"];
  abortSignal?: AbortSignal;
  sessionTarget?: CommandQueueAdmissionOptions["sessionTarget"];
  onWait?: (waitMs: number, queuedAhead: number) => void;
  releaseQueuedAbort?: () => void;
};

type QueueFifo = {
  head: QueueEntry | undefined;
  tail: QueueEntry | undefined;
};

type LaneQueue = {
  background: QueueFifo;
  normal: QueueFifo;
  foreground: QueueFifo;
  length: number;
};

export type LaneState = {
  lane: string;
  queue: LaneQueue;
  activeTasks: Map<number, QueueEntry>;
  maxConcurrent: number;
  draining: boolean;
  generation: number;
};

export function getLaneState(lane: string): LaneState {
  const queueState = getQueueState();
  const existing = queueState.lanes.get(lane);
  if (existing) {
    return existing;
  }
  const created: LaneState = {
    lane,
    queue: createLaneQueue(),
    activeTasks: new Map(),
    maxConcurrent: getDefaultLaneConcurrency(lane),
    draining: false,
    generation: 0,
  };
  queueState.lanes.set(lane, created);
  return created;
}

export type LaneGroupState = {
  group: string;
  budget: number;
  members: Set<string>;
  /**
   * Lanes whose names start with one of these prefixes also belong to the
   * group. Per-agent cron lanes are named at run time, so an exact member
   * list cannot enumerate them; a prefix keeps them inside the same shared
   * budget without publishing every agent id up front.
   */
  memberPrefixes: string[];
  reservations: Map<string, number>;
};

function createQueueFifo(): QueueFifo {
  return { head: undefined, tail: undefined };
}

function createLaneQueue(): LaneQueue {
  return {
    background: createQueueFifo(),
    normal: createQueueFifo(),
    foreground: createQueueFifo(),
    length: 0,
  };
}

function getPriorityFifo(queue: LaneQueue, priority: QueuePriority): QueueFifo {
  switch (priority) {
    case 1:
      return queue.foreground;
    case -1:
      return queue.background;
    default:
      return queue.normal;
  }
}

/** Append to a priority FIFO; return enqueue-time backlog, not predicted admission order. */
export function enqueueLaneQueue(queue: LaneQueue, entry: QueueEntry): number {
  const fifo = getPriorityFifo(queue, entry.priority);
  const queuedAhead = queue.length;
  entry.queued = true;
  entry.previous = fifo.tail;
  entry.next = undefined;
  if (fifo.tail) {
    fifo.tail.next = entry;
  } else {
    fifo.head = entry;
  }
  fifo.tail = entry;
  queue.length += 1;
  return queuedAhead;
}

export function peekLaneQueue(queue: LaneQueue): QueueEntry | undefined {
  let selected = queue.foreground.head;
  for (const head of [queue.normal.head, queue.background.head]) {
    if (head && (!selected || compareQueueEntries(head, selected) < 0)) {
      selected = head;
    }
  }
  return selected;
}

/** Bound priority overtaking without timers, promotion, or scanning a backlog. */
export function compareQueueEntries(left: QueueEntry, right: QueueEntry): number {
  return (
    left.enqueuedAt -
      right.enqueuedAt +
      (right.priority - left.priority) * PRIORITY_HEAD_START_MS || left.sequence - right.sequence
  );
}

export function dequeueLaneQueue(queue: LaneQueue): QueueEntry | undefined {
  const entry = peekLaneQueue(queue);
  if (entry) {
    removeLaneQueueEntry(queue, entry);
  }
  return entry;
}

/** Unlink without scanning successors, including when one abort cancels an entire backlog. */
export function removeLaneQueueEntry(queue: LaneQueue, entry: QueueEntry): boolean {
  if (!entry.queued) {
    return false;
  }
  const fifo = getPriorityFifo(queue, entry.priority);
  if (entry.previous) {
    entry.previous.next = entry.next;
  } else {
    fifo.head = entry.next;
  }
  if (entry.next) {
    entry.next.previous = entry.previous;
  } else {
    fifo.tail = entry.previous;
  }
  entry.queued = undefined;
  queue.length -= 1;
  // A completed entry must not retain its neighbours or expose stale membership
  // if listener cleanup reenters the queue.
  const releaseQueuedAbort = entry.releaseQueuedAbort;
  entry.previous = undefined;
  entry.next = undefined;
  entry.releaseQueuedAbort = undefined;
  releaseQueuedAbort?.();
  return true;
}

/**
 * Keep queue runtime state on globalThis so every bundled entry/chunk shares
 * the same lanes, counters, and draining flag in production builds.
 */
const COMMAND_QUEUE_STATE_KEY = Symbol.for("openclaw.commandQueueState");
const queueState = resolveGlobalSingleton(COMMAND_QUEUE_STATE_KEY, () => ({
  lanes: new Map<string, LaneState>(),
  nextTaskId: 1,
  nextQueueSequence: 1,
  laneGroups: new Map<string, LaneGroupState>(),
  laneGroupByLane: new Map<string, string>(),
  laneGroupByPrefix: new Map<string, string>(),
}));

export function getQueueState() {
  return queueState;
}

export function normalizeLane(lane: string): string {
  return lane.trim() || CommandLane.Main;
}
