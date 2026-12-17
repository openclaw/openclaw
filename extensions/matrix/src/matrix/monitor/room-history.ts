import type { HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import { setBoundedMap } from "./bounded-cache.js";

const DEFAULT_MAX_QUEUE_SIZE = 200;
const DEFAULT_MAX_ROOM_QUEUES = 1000;
const MAX_WATERMARK_ENTRIES = 5000;
const MAX_PREPARED_TRIGGER_ENTRIES = 500;
const MAX_THREAD_QUEUES_PER_ROOM = 200;

export type { HistoryEntry };

type HistorySnapshotToken = {
  snapshotIdx: number;
};

export type ReservedHistorySlot = HistorySnapshotToken & {
  slotIdx: number;
  watermarkIdx?: number;
};

type QueuedHistoryEntry = HistoryEntry & {
  discarded?: true;
  reserved?: true;
  consumedBy?: Set<string>;
};

type PreparedTriggerResult = {
  history: HistoryEntry[];
} & HistorySnapshotToken;

type HistoryQueue = {
  entries: QueuedHistoryEntry[];
  baseIndex: number;
  preparedTriggers: Map<string, PreparedTriggerResult>;
};

type RoomQueue = HistoryQueue & {
  threadQueues: Map<string, HistoryQueue>;
};

export function createRoomHistoryTracker(
  maxQueueSize = DEFAULT_MAX_QUEUE_SIZE,
  maxRoomQueues = DEFAULT_MAX_ROOM_QUEUES,
  maxWatermarkEntries = MAX_WATERMARK_ENTRIES,
  maxPreparedTriggerEntries = MAX_PREPARED_TRIGGER_ENTRIES,
) {
  const roomQueues = new Map<string, RoomQueue>();
  const agentWatermarks = new Map<string, number>();

  function clearWatermarks(roomId: string, threadRootId?: string): void {
    for (const key of agentWatermarks.keys()) {
      const parsed = JSON.parse(key) as { roomId?: string; scope?: string } | null;
      if (
        parsed?.roomId === roomId &&
        (threadRootId === undefined || parsed.scope === threadRootId)
      ) {
        agentWatermarks.delete(key);
      }
    }
  }

  function createHistoryQueue(): HistoryQueue {
    return {
      entries: [],
      baseIndex: 0,
      preparedTriggers: new Map(),
    };
  }

  function getOrCreateQueue(roomId: string): RoomQueue {
    let queue = roomQueues.get(roomId);
    if (!queue) {
      queue = {
        ...createHistoryQueue(),
        threadQueues: new Map(),
      };
      roomQueues.set(roomId, queue);
      if (roomQueues.size > maxRoomQueues) {
        const oldest = roomQueues.keys().next().value;
        if (oldest !== undefined) {
          roomQueues.delete(oldest);
          clearWatermarks(oldest);
        }
      }
    }
    return queue;
  }

  function getOrCreateThreadQueue(
    roomId: string,
    roomQueue: RoomQueue,
    threadRootId: string,
  ): HistoryQueue {
    let queue = roomQueue.threadQueues.get(threadRootId);
    if (!queue) {
      queue = createHistoryQueue();
      roomQueue.threadQueues.set(threadRootId, queue);
      if (roomQueue.threadQueues.size > MAX_THREAD_QUEUES_PER_ROOM) {
        const oldest = roomQueue.threadQueues.keys().next().value;
        if (oldest !== undefined) {
          roomQueue.threadQueues.delete(oldest);
          clearWatermarks(roomId, oldest);
        }
      }
    }
    return queue;
  }

  function getScopedQueue(roomId: string, threadRootId?: string): HistoryQueue {
    const roomQueue = getOrCreateQueue(roomId);
    return threadRootId ? getOrCreateThreadQueue(roomId, roomQueue, threadRootId) : roomQueue;
  }

  function findScopedQueue(roomId: string, threadRootId?: string): HistoryQueue | undefined {
    const roomQueue = roomQueues.get(roomId);
    if (!roomQueue) {
      return undefined;
    }
    return threadRootId ? roomQueue.threadQueues.get(threadRootId) : roomQueue;
  }

  function appendToQueue(queue: HistoryQueue, entry: QueuedHistoryEntry): HistorySnapshotToken {
    queue.entries.push(entry);
    if (queue.entries.length > maxQueueSize) {
      const overflow = queue.entries.length - maxQueueSize;
      queue.entries.splice(0, overflow);
      queue.baseIndex += overflow;
    }
    return {
      snapshotIdx: queue.baseIndex + queue.entries.length,
    };
  }

  function wmKey(agentId: string, roomId: string, threadRootId?: string): string {
    return JSON.stringify({
      agentId,
      roomId,
      scope: threadRootId ?? "main",
    });
  }

  function preparedTriggerKey(agentId: string, messageId?: string): string | null {
    if (!messageId?.trim()) {
      return null;
    }
    return `${agentId}:${messageId.trim()}`;
  }

  function rememberWatermark(key: string, snapshotIdx: number): void {
    const nextSnapshotIdx = Math.max(agentWatermarks.get(key) ?? 0, snapshotIdx);
    agentWatermarks.delete(key);
    setBoundedMap(agentWatermarks, key, nextSnapshotIdx, maxWatermarkEntries);
  }

  function markConsumedAfterReservedGap(
    queue: HistoryQueue,
    key: string,
    firstReservedRel: number,
    snapshotIdx: number,
  ): void {
    const endRel = Math.min(snapshotIdx - queue.baseIndex, queue.entries.length);
    for (let rel = firstReservedRel + 1; rel < endRel; rel += 1) {
      const entry = queue.entries[rel];
      if (!entry || entry.reserved || entry.discarded) {
        continue;
      }
      entry.consumedBy ??= new Set<string>();
      entry.consumedBy.add(key);
    }
  }

  function rememberPreparedTrigger(
    queue: HistoryQueue,
    retryKey: string,
    prepared: PreparedTriggerResult,
  ): PreparedTriggerResult {
    queue.preparedTriggers.delete(retryKey);
    setBoundedMap(queue.preparedTriggers, retryKey, prepared, maxPreparedTriggerEntries);
    return prepared;
  }

  function prepareTrigger(
    agentId: string,
    roomId: string,
    limit: number,
    entry: HistoryEntry,
    threadRootId?: string,
    reservedSlot?: ReservedHistorySlot,
  ): PreparedTriggerResult {
    let slot = reservedSlot;
    const queue = getScopedQueue(roomId, threadRootId);
    if (slot) {
      const rel = slot.slotIdx - queue.baseIndex;
      if (rel < 0 || rel >= queue.entries.length) {
        slot = undefined;
      }
    }
    const retryKey = preparedTriggerKey(agentId, entry.messageId);
    if (retryKey) {
      const prepared = queue.preparedTriggers.get(retryKey);
      if (prepared) {
        if (slot) {
          discardPending(roomId, slot, threadRootId);
        }
        return rememberPreparedTrigger(queue, retryKey, prepared);
      }
    }
    if (slot) {
      queue.entries[slot.slotIdx - queue.baseIndex] = entry;
    }
    const requestedEndAbsExclusive = slot?.slotIdx;
    const startAbsOverride = slot?.watermarkIdx;
    const endAbsExclusive = requestedEndAbsExclusive ?? queue.baseIndex + queue.entries.length;
    let history: HistoryEntry[] = [];
    if (!(limit <= 0 || queue.entries.length === 0)) {
      const key = wmKey(agentId, roomId, threadRootId);
      const wm = startAbsOverride ?? agentWatermarks.get(key) ?? 0;
      const startAbs = Math.max(wm, queue.baseIndex);
      const startRel = startAbs - queue.baseIndex;
      const endRel = Math.max(
        startRel,
        Math.min(endAbsExclusive - queue.baseIndex, queue.entries.length),
      );
      const available = queue.entries
        .slice(startRel, endRel)
        .filter((queued) => !queued.discarded && !queued.reserved && !queued.consumedBy?.has(key));
      history = available.length > limit ? available.slice(-limit) : available;
    }
    const prepared = {
      history,
      ...(slot ? { snapshotIdx: slot.slotIdx + 1 } : appendToQueue(queue, entry)),
    };
    if (retryKey) {
      return rememberPreparedTrigger(queue, retryKey, prepared);
    }
    return prepared;
  }

  function finalizePending(
    roomId: string,
    slot: ReservedHistorySlot,
    entry: QueuedHistoryEntry,
    threadRootId?: string,
  ): void {
    const queue = findScopedQueue(roomId, threadRootId);
    if (!queue) {
      return;
    }
    const rel = slot.slotIdx - queue.baseIndex;
    if (rel < 0 || rel >= queue.entries.length) {
      return;
    }
    queue.entries[rel] = entry;
  }

  function discardPending(roomId: string, slot: ReservedHistorySlot, threadRootId?: string) {
    finalizePending(
      roomId,
      slot,
      { sender: "", body: "", messageId: undefined, discarded: true },
      threadRootId,
    );
  }

  return {
    recordPending(roomId: string, entry: HistoryEntry, threadRootId?: string) {
      const queue = getScopedQueue(roomId, threadRootId);
      appendToQueue(queue, entry);
    },

    reservePending(agentId: string, roomId: string, entry: HistoryEntry, threadRootId?: string) {
      const queue = getScopedQueue(roomId, threadRootId);
      const snapshot = appendToQueue(queue, { ...entry, reserved: true });
      return {
        ...snapshot,
        slotIdx: snapshot.snapshotIdx - 1,
        watermarkIdx: agentWatermarks.get(wmKey(agentId, roomId, threadRootId)) ?? 0,
      };
    },

    finalizePending,

    discardPending,
    prepareTrigger,

    consumeHistory(
      agentId: string,
      roomId: string,
      snapshot: HistorySnapshotToken,
      messageId?: string,
      threadRootId?: string,
    ) {
      const key = wmKey(agentId, roomId, threadRootId);
      const queue = findScopedQueue(roomId, threadRootId);
      if (!queue) {
        agentWatermarks.delete(key);
        return;
      }
      const firstReservedRel = queue.entries.findIndex(
        (entry, index) => entry.reserved === true && queue.baseIndex + index < snapshot.snapshotIdx,
      );
      if (firstReservedRel >= 0) {
        markConsumedAfterReservedGap(queue, key, firstReservedRel, snapshot.snapshotIdx);
      }
      const consumableSnapshotIdx =
        firstReservedRel >= 0 ? queue.baseIndex + firstReservedRel : snapshot.snapshotIdx;
      rememberWatermark(key, consumableSnapshotIdx);
      const retryKey = preparedTriggerKey(agentId, messageId);
      if (retryKey) {
        queue.preparedTriggers.delete(retryKey);
      }
    },
  };
}
