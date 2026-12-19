import type { ISendEventResponse } from "matrix-js-sdk/lib/@types/requests.js";
import type { MatrixEvent } from "matrix-js-sdk/lib/models/event.js";
import { MatrixScheduler } from "matrix-js-sdk/lib/scheduler.js";
import { withoutMatrixSendCurrentness } from "./send-currentness.js";

type SendOutcome =
  | { kind: "sent"; result: ISendEventResponse }
  | { kind: "rejected"; error: unknown };

type PendingRecord = {
  event: MatrixEvent;
};

type RoomQueueEntry = {
  scheduler: MatrixScheduler<SendOutcome>;
  pendingRecords: Set<PendingRecord>;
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

  private untrackFirstRemovedEvent(entry: RoomQueueEntry, event: MatrixEvent): void {
    const currentId = event.getId();
    for (const record of entry.pendingRecords) {
      if (record.event.getId() === currentId) {
        entry.pendingRecords.delete(record);
        return;
      }
    }
  }

  private pruneRoomQueueIfIdle(queueKey: string, entry: RoomQueueEntry): void {
    if (entry.pendingRecords.size === 0 && this.roomQueues.get(queueKey) === entry) {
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
        pendingRecords: new Set(),
      };
      this.roomQueues.set(queueKey, entry);
    }
    const queued = entry.scheduler.queueEvent(event);
    if (!queued) {
      this.pruneRoomQueueIfIdle(queueKey, entry);
      return null;
    }
    const activeEntry = entry;
    const record: PendingRecord = { event };
    activeEntry.pendingRecords.add(record);
    return queued.then(
      (outcome) => {
        activeEntry.pendingRecords.delete(record);
        this.pruneRoomQueueIfIdle(queueKey, activeEntry);
        if (outcome.kind === "rejected") {
          throw outcome.error;
        }
        return outcome.result;
      },
      (error) => {
        activeEntry.pendingRecords.delete(record);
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
      this.untrackFirstRemovedEvent(entry, event);
      this.pruneRoomQueueIfIdle(queueKey, entry);
    }
    return removed;
  }
}
