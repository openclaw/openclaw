import type { ISendEventResponse } from "matrix-js-sdk/lib/@types/requests.js";
import type { MatrixEvent } from "matrix-js-sdk/lib/models/event.js";
import { MatrixScheduler } from "matrix-js-sdk/lib/scheduler.js";
import { withoutMatrixSendCurrentness } from "./send-currentness.js";

type SendOutcome =
  | { kind: "sent"; result: ISendEventResponse }
  | { kind: "rejected"; error: unknown };

type PendingRecord = {
  event: MatrixEvent;
  trackedId: string | undefined;
};

type RoomQueueEntry = {
  scheduler: MatrixScheduler<SendOutcome>;
  pendingById: Map<string, Set<PendingRecord>>;
  pendingWithoutId: Set<PendingRecord>;
  pendingByEvent: Map<MatrixEvent, Set<PendingRecord>>;
  pendingCount: number;
};

function queueMessagesPerRoom(event: MatrixEvent): string | null {
  const baseQueue = MatrixScheduler.QUEUE_MESSAGES(event);
  if (baseQueue === null) {
    return null;
  }
  const roomId = event.getRoomId();
  return roomId ? `${baseQueue}:${roomId}` : baseQueue;
}

export class MatrixSendScheduler extends MatrixScheduler {
  private readonly roomQueues = new Map<string, RoomQueueEntry>();
  private wrappedProcessEvent: ((event: MatrixEvent) => Promise<SendOutcome>) | null = null;

  constructor(private readonly wasCurrentnessRejected: (event: MatrixEvent) => boolean) {
    super();
  }

  private trackPendingEvent(entry: RoomQueueEntry, event: MatrixEvent): PendingRecord {
    const trackedId = event.getId();
    const record: PendingRecord = { event, trackedId };
    if (trackedId !== undefined) {
      let bucket = entry.pendingById.get(trackedId);
      if (!bucket) {
        bucket = new Set();
        entry.pendingById.set(trackedId, bucket);
      }
      bucket.add(record);
    } else {
      entry.pendingWithoutId.add(record);
    }
    let byEvent = entry.pendingByEvent.get(event);
    if (!byEvent) {
      byEvent = new Set();
      entry.pendingByEvent.set(event, byEvent);
    }
    byEvent.add(record);
    entry.pendingCount += 1;
    return record;
  }

  private untrackRecord(entry: RoomQueueEntry, record: PendingRecord): boolean {
    let removed = false;
    if (record.trackedId !== undefined) {
      const bucket = entry.pendingById.get(record.trackedId);
      if (bucket?.delete(record)) {
        removed = true;
        if (bucket.size === 0) {
          entry.pendingById.delete(record.trackedId);
        }
      }
    } else if (entry.pendingWithoutId.delete(record)) {
      removed = true;
    }
    if (!removed) {
      return false;
    }
    const byEvent = entry.pendingByEvent.get(record.event);
    if (byEvent) {
      byEvent.delete(record);
      if (byEvent.size === 0) {
        entry.pendingByEvent.delete(record.event);
      }
    }
    entry.pendingCount -= 1;
    return true;
  }

  private untrackRemovedEvent(entry: RoomQueueEntry, event: MatrixEvent): void {
    const currentId = event.getId();
    let untracked = 0;
    const byEvent = entry.pendingByEvent.get(event);
    if (byEvent) {
      for (const record of [...byEvent]) {
        if (this.untrackRecord(entry, record)) {
          untracked += 1;
        }
      }
    }
    const idCandidates =
      currentId !== undefined ? entry.pendingById.get(currentId) : entry.pendingWithoutId;
    if (idCandidates) {
      for (const record of [...idCandidates]) {
        if (record.event.getId() === currentId && this.untrackRecord(entry, record)) {
          untracked += 1;
        }
      }
    }
    if (untracked === 0) {
      for (const records of [...entry.pendingByEvent.values()]) {
        for (const record of [...records]) {
          if (record.event.getId() === currentId) {
            this.untrackRecord(entry, record);
          }
        }
      }
    }
  }

  private pruneRoomQueueIfIdle(queueKey: string, entry: RoomQueueEntry): void {
    if (entry.pendingCount === 0 && this.roomQueues.get(queueKey) === entry) {
      this.roomQueues.delete(queueKey);
    }
  }

  override setProcessFunction(
    processEvent: (event: MatrixEvent) => Promise<ISendEventResponse>,
  ): void {
    const wrapped = async (event: MatrixEvent): Promise<SendOutcome> => {
      try {
        return {
          kind: "sent",
          result: await withoutMatrixSendCurrentness(() => processEvent(event)),
        };
      } catch (error) {
        if (!this.wasCurrentnessRejected(event)) {
          throw error;
        }
        return { kind: "rejected", error };
      }
    };
    this.wrappedProcessEvent = wrapped;
    for (const entry of this.roomQueues.values()) {
      entry.scheduler.setProcessFunction(wrapped);
    }
  }

  override queueEvent(event: MatrixEvent): Promise<ISendEventResponse> | null {
    const queueKey = queueMessagesPerRoom(event);
    if (queueKey === null) {
      return null;
    }
    let entry = this.roomQueues.get(queueKey);
    if (!entry) {
      const scheduler = new MatrixScheduler<SendOutcome>(
        MatrixScheduler.RETRY_BACKOFF_RATELIMIT,
        MatrixScheduler.QUEUE_MESSAGES,
      );
      if (this.wrappedProcessEvent) {
        scheduler.setProcessFunction(this.wrappedProcessEvent);
      }
      entry = {
        scheduler,
        pendingById: new Map(),
        pendingWithoutId: new Set(),
        pendingByEvent: new Map(),
        pendingCount: 0,
      };
      this.roomQueues.set(queueKey, entry);
    }
    const queued = entry.scheduler.queueEvent(event);
    if (!queued) {
      this.pruneRoomQueueIfIdle(queueKey, entry);
      return null;
    }
    const activeEntry = entry;
    const record = this.trackPendingEvent(activeEntry, event);
    return queued.then(
      (outcome) => {
        this.untrackRecord(activeEntry, record);
        this.pruneRoomQueueIfIdle(queueKey, activeEntry);
        if (outcome.kind === "rejected") {
          throw outcome.error;
        }
        return outcome.result;
      },
      (error) => {
        this.untrackRecord(activeEntry, record);
        this.pruneRoomQueueIfIdle(queueKey, activeEntry);
        throw error;
      },
    );
  }

  override getQueueForEvent(event: MatrixEvent): MatrixEvent[] | null {
    const queueKey = queueMessagesPerRoom(event);
    if (queueKey === null) {
      return null;
    }
    return this.roomQueues.get(queueKey)?.scheduler.getQueueForEvent(event) ?? null;
  }

  override removeEventFromQueue(event: MatrixEvent): boolean {
    const queueKey = queueMessagesPerRoom(event);
    if (queueKey === null) {
      return false;
    }
    const entry = this.roomQueues.get(queueKey);
    if (!entry) {
      return false;
    }
    const removed = entry.scheduler.removeEventFromQueue(event);
    if (removed) {
      this.untrackRemovedEvent(entry, event);
      this.pruneRoomQueueIfIdle(queueKey, entry);
    }
    return removed;
  }
}
