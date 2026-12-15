import type { ISendEventResponse } from "matrix-js-sdk/lib/@types/requests.js";
import type { MatrixEvent } from "matrix-js-sdk/lib/models/event.js";
import { MatrixScheduler } from "matrix-js-sdk/lib/scheduler.js";
import { withoutMatrixSendCurrentness } from "./send-currentness.js";

type SendOutcome =
  | { kind: "sent"; result: ISendEventResponse }
  | { kind: "rejected"; error: unknown };

function queueMessagesPerRoom(event: MatrixEvent): string | null {
  const baseQueue = MatrixScheduler.QUEUE_MESSAGES(event);
  if (baseQueue === null) {
    return null;
  }
  const roomId = event.getRoomId();
  return roomId ? `${baseQueue}:${roomId}` : baseQueue;
}

export class MatrixSendScheduler extends MatrixScheduler {
  private readonly roomQueues = new Map<string, MatrixScheduler<SendOutcome>>();
  private wrappedProcessEvent: ((event: MatrixEvent) => Promise<SendOutcome>) | null = null;

  constructor(private readonly wasCurrentnessRejected: (event: MatrixEvent) => boolean) {
    super();
  }

  private pruneRoomQueue(
    queueKey: string,
    scheduler: MatrixScheduler<SendOutcome>,
    event: MatrixEvent,
  ): void {
    if (this.roomQueues.get(queueKey) !== scheduler) {
      return;
    }
    const remaining = scheduler.getQueueForEvent(event);
    if (!remaining || remaining.length === 0) {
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
    for (const scheduler of this.roomQueues.values()) {
      scheduler.setProcessFunction(wrapped);
    }
  }

  override queueEvent(event: MatrixEvent): Promise<ISendEventResponse> | null {
    const queueKey = queueMessagesPerRoom(event);
    if (queueKey === null) {
      return null;
    }
    let scheduler = this.roomQueues.get(queueKey);
    if (!scheduler) {
      scheduler = new MatrixScheduler<SendOutcome>(
        MatrixScheduler.RETRY_BACKOFF_RATELIMIT,
        MatrixScheduler.QUEUE_MESSAGES,
      );
      if (this.wrappedProcessEvent) {
        scheduler.setProcessFunction(this.wrappedProcessEvent);
      }
      this.roomQueues.set(queueKey, scheduler);
    }
    const queued = scheduler.queueEvent(event);
    if (!queued) {
      this.pruneRoomQueue(queueKey, scheduler, event);
      return null;
    }
    const activeScheduler = scheduler;
    return queued.then(
      (outcome) => {
        this.pruneRoomQueue(queueKey, activeScheduler, event);
        if (outcome.kind === "rejected") {
          throw outcome.error;
        }
        return outcome.result;
      },
      (error) => {
        this.pruneRoomQueue(queueKey, activeScheduler, event);
        throw error;
      },
    );
  }

  override getQueueForEvent(event: MatrixEvent): MatrixEvent[] | null {
    const queueKey = queueMessagesPerRoom(event);
    if (queueKey === null) {
      return null;
    }
    return this.roomQueues.get(queueKey)?.getQueueForEvent(event) ?? null;
  }

  override removeEventFromQueue(event: MatrixEvent): boolean {
    const queueKey = queueMessagesPerRoom(event);
    if (queueKey === null) {
      return false;
    }
    const scheduler = this.roomQueues.get(queueKey);
    if (!scheduler) {
      return false;
    }
    const removed = scheduler.removeEventFromQueue(event);
    if (removed) {
      this.pruneRoomQueue(queueKey, scheduler, event);
    }
    return removed;
  }
}
