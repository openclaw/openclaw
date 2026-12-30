import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners } from "../shared/listeners.js";
import type {
  CommandQueueAdmissionOptions,
  CommandQueueWait,
  SubagentTaskCapacity,
} from "./command-queue.types.js";
import { CommandLane, SUBAGENT_LANE_PREFIX, SWARM_LANE_PREFIX } from "./lanes.js";

export function getDefaultLaneConcurrency(lane: string): number {
  if (lane === "restart-recovery") {
    return 4;
  }
  return lane.startsWith(SUBAGENT_LANE_PREFIX) && !lane.startsWith(SWARM_LANE_PREFIX)
    ? (getQueueState().lanes.get(CommandLane.Subagent)?.maxConcurrent ?? 1)
    : 1;
}

export type QueuePriority = -1 | 0 | 1;

const PRIORITY_HEAD_START_MS = 15_000;

export type QueueEntry = CommandQueueWait & {
  subagentTask?: CommandQueueAdmissionOptions["subagentTask"];
  subagentTaskOwner?: object;
  startedAt?: number;
  previous?: QueueEntry;
  next?: QueueEntry;
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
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

export function enqueueLaneQueue(queue: LaneQueue, entry: QueueEntry): number {
  const waiting = entry.subagentTask?.waiting;
  waiting?.set(entry.lane, (waiting.get(entry.lane) ?? 0) + 1);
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

function firstReady(head: QueueEntry | undefined) {
  let ready = head;
  while (ready?.subagentTask && ready.subagentTask.active >= ready.subagentTask.maxConcurrent) {
    ready = ready.next;
  }
  return ready;
}

export function peekLaneQueue(queue: LaneQueue): QueueEntry | undefined {
  let selected = firstReady(queue.foreground.head);
  for (const head of [firstReady(queue.normal.head), firstReady(queue.background.head)]) {
    if (head && (!selected || compareQueueEntries(head, selected) < 0)) {
      selected = head;
    }
  }
  return selected;
}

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
  const owner = entry.subagentTaskOwner;
  if (owner && queueState.subagentReadmissions.get(owner) === entry) {
    queueState.subagentReadmissions.delete(owner);
  }
  const waiting = entry.subagentTask?.waiting;
  if (waiting) {
    const remaining = (waiting.get(entry.lane) ?? 1) - 1;
    if (remaining) {
      waiting.set(entry.lane, remaining);
    } else {
      waiting.delete(entry.lane);
    }
  }
  const releaseQueuedAbort = entry.releaseQueuedAbort;
  entry.previous = undefined;
  entry.next = undefined;
  entry.releaseQueuedAbort = undefined;
  releaseQueuedAbort?.();
  return true;
}

const COMMAND_QUEUE_STATE_KEY = Symbol.for("openclaw.commandQueueState");
const queueState = resolveGlobalSingleton(COMMAND_QUEUE_STATE_KEY, () => ({
  lanes: new Map<string, LaneState>(),
  subagentHolders: new WeakMap<object, Map<QueueEntry, number>>(),
  subagentReadmissions: new WeakMap<object, QueueEntry>(),
  slotChanges: new WeakMap<LaneState | SubagentTaskCapacity, Set<() => void>>(),
  nextTaskId: 1,
  nextQueueSequence: 1,
  laneGroups: new Map<string, LaneGroupState>(),
  laneGroupByLane: new Map<string, string>(),
}));

export function getQueueState() {
  return queueState;
}

export function holdSubagentSlot(entry: QueueEntry, taskId: number) {
  const owner = entry.subagentTaskOwner;
  if (!owner) {
    return undefined;
  }
  const held = queueState.subagentHolders.get(owner) ?? new Map<QueueEntry, number>();
  held.set(entry, taskId);
  queueState.subagentHolders.set(owner, held);
  return () => {
    held.delete(entry);
    if (!held.size) {
      queueState.subagentHolders.delete(owner);
    }
  };
}

export function onHeldSubagentSlotChange(owner: object, listener: () => void) {
  const held = queueState.subagentHolders.get(owner);
  if (!held) {
    return undefined;
  }
  const resources = new Set<LaneState | SubagentTaskCapacity>();
  for (const entry of held.keys()) {
    const lane = queueState.lanes.get(entry.lane);
    if (lane) {
      resources.add(lane);
    }
    if (entry.subagentTask) {
      resources.add(entry.subagentTask);
    }
  }
  for (const resource of resources) {
    const listeners = queueState.slotChanges.get(resource) ?? new Set<() => void>();
    listeners.add(listener);
    queueState.slotChanges.set(resource, listeners);
  }
  return () => {
    for (const resource of resources) {
      queueState.slotChanges.get(resource)?.delete(listener);
    }
  };
}

export function notifySubagentSlotObservers(resource: LaneState | SubagentTaskCapacity) {
  const listeners = queueState.slotChanges.get(resource);
  if (listeners?.size) {
    notifyListeners(listeners, undefined);
  }
}

export function trackSubagentReadmission(lane: LaneState, entry: QueueEntry) {
  const owner = entry.subagentTaskOwner;
  if (!owner || !entry.subagentTask || !queueState.subagentHolders.has(owner)) {
    return;
  }
  queueState.subagentReadmissions.set(owner, entry);
  notifySubagentSlotObservers(lane);
  notifySubagentSlotObservers(entry.subagentTask);
}

function holdsBlockingSlot(
  held: ReadonlyMap<QueueEntry, number>,
  lane: LaneState | undefined,
  capacity: QueueEntry["subagentTask"],
) {
  for (const [entry, taskId] of held) {
    if (capacity && entry.subagentTask === capacity && capacity.active >= capacity.maxConcurrent) {
      return true;
    }
    if (
      lane &&
      lane.activeTasks.size >= lane.maxConcurrent &&
      lane.activeTasks.get(taskId) === entry
    ) {
      return true;
    }
  }
  return false;
}

export function isSubagentWaitBlockedBy(
  owner: object,
  wait: Readonly<CommandQueueWait>,
  capacity: QueueEntry["subagentTask"],
) {
  const held = queueState.subagentHolders.get(owner);
  if (!held || !wait.queued) {
    return false;
  }
  const lane = queueState.lanes.get(wait.lane);
  if (holdsBlockingSlot(held, lane, capacity)) {
    return true;
  }
  if (lane?.maxConcurrent !== 1 || lane.activeTasks.size !== 1) {
    return false;
  }
  const [serializer] = lane.activeTasks.values();
  const holder = serializer?.subagentTaskOwner;
  const resume = holder && queueState.subagentReadmissions.get(holder);
  return Boolean(
    resume?.queued &&
    holdsBlockingSlot(held, queueState.lanes.get(resume.lane), resume.subagentTask),
  );
}

export function normalizeLane(lane: string): string {
  return lane.trim() || CommandLane.Main;
}
