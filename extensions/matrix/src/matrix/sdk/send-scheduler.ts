import type { ISendEventResponse } from "matrix-js-sdk/lib/@types/requests.js";
import type { MatrixEvent } from "matrix-js-sdk/lib/models/event.js";
import { MatrixScheduler } from "matrix-js-sdk/lib/scheduler.js";
import { withoutMatrixSendCurrentness } from "./send-currentness.js";

type SendOutcome =
  | { kind: "sent"; result: ISendEventResponse }
  | { kind: "rejected"; error: unknown };

type RoomQueueEntry = {
  scheduler: MatrixScheduler<SendOutcome>;
  pendingById: Map<string, Set<MatrixEvent>>;
  pendingWithoutId: Set<MatrixEvent>;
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

  private trackPendingEvent(entry: RoomQueueEntry, event: MatrixEvent): void {
    const eventId = event.getId();
    if (eventId !== undefined) {
      let bucket = entry.pendingById.get(eventId);
      if (!bucket) {
        bucket = new Set();
        entry.pendingById.set(eventId, bucket);
      }
      if (!bucket.has(event)) {
        bucket.add(event);
        entry.pendingCount += 1;
      }
      return;
    }
    if (!entry.pendingWithoutId.has(event)) {
      entry.pendingWithoutId.add(event);
      entry.pendingCount += 1;
    }
  }

  private untrackSettledEvent(entry: RoomQueueEntry, event: MatrixEvent): void {
    const eventId = event.getId();
    if (eventId !== undefined) {
      const bucket = entry.pendingById.get(eventId);
      if (bucket?.delete(event)) {
        entry.pendingCount -= 1;
        if (bucket.size === 0) {
          entry.pendingById.delete(eventId);
        }
      }
      return;
    }
    if (entry.pendingWithoutId.delete(event)) {
      entry.pendingCount -= 1;
    }
  }

  private untrackRemovedEvent(entry: RoomQueueEntry, event: MatrixEvent): void {
    const eventId = event.getId();
    if (eventId !== undefined) {
      const bucket = entry.pendingById.get(eventId);
      if (bucket) {
        entry.pendingCount -= bucket.size;
        entry.pendingById.delete(eventId);
      }
      return;
    }
    if (entry.pendingWithoutId.size > 0) {
      entry.pendingCount -= entry.pendingWithoutId.size;
      entry.pendingWithoutId.clear();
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
    this.trackPendingEvent(activeEntry, event);
    return queued.then(
      (outcome) => {
        this.untrackSettledEvent(activeEntry, event);
        this.pruneRoomQueueIfIdle(queueKey, activeEntry);
        if (outcome.kind === "rejected") {
          throw outcome.error;
        }
        return outcome.result;
      },
      (error) => {
        this.untrackSettledEvent(activeEntry, event);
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
