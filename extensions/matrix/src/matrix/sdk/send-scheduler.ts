import type { ISendEventResponse } from "matrix-js-sdk/lib/@types/requests.js";
import { ConnectionError, HTTPError } from "matrix-js-sdk/lib/http-api/index.js";
import { EventStatus } from "matrix-js-sdk/lib/models/event-status.js";
import type { MatrixEvent } from "matrix-js-sdk/lib/models/event.js";
import { MatrixScheduler } from "matrix-js-sdk/lib/scheduler.js";
import { withoutMatrixSendCurrentness } from "./send-currentness.js";

type SendOutcome =
  | { kind: "sent"; result: ISendEventResponse }
  | { kind: "rejected"; error: unknown };

export class MatrixSendScheduler extends MatrixScheduler {
  private readonly queue = new MatrixScheduler<SendOutcome>(
    this.retryAlgorithm,
    this.queueAlgorithm,
  );

  constructor(private readonly wasCurrentnessRejected: (event: MatrixEvent) => boolean) {
    // SDK 45 splits messages by room and retries connection failures. OpenClaw
    // preserves the shared FIFO and the original retry policy across rooms.
    super(MatrixScheduler.RETRY_BACKOFF_RATELIMIT.bind(MatrixScheduler), (event) =>
      MatrixScheduler.QUEUE_MESSAGES(event) === null ? null : "message",
    );
  }

  override setProcessFunction(
    processEvent: (event: MatrixEvent) => Promise<ISendEventResponse>,
  ): void {
    this.queue.setProcessFunction(async (event) => {
      try {
        return {
          kind: "sent",
          result: await withoutMatrixSendCurrentness(() => processEvent(event)),
        };
      } catch (error) {
        // SDK 45 prepares events inside the queue. A key request can fail with
        // the same error as a send, but must not clear other rooms’ messages.
        if (
          event.status !== EventStatus.ENCRYPTING &&
          !this.wasCurrentnessRejected(event) &&
          (error instanceof HTTPError || error instanceof ConnectionError)
        ) {
          throw error;
        }
        return { kind: "rejected", error };
      }
    });
  }

  override queueEvent(event: MatrixEvent): Promise<ISendEventResponse> | null {
    const queued = this.queue.queueEvent(event);
    return queued
      ? queued.then((outcome) => {
          if (outcome.kind === "rejected") {
            throw outcome.error;
          }
          return outcome.result;
        })
      : null;
  }

  override getQueueForEvent(event: MatrixEvent): MatrixEvent[] | null {
    return this.queue.getQueueForEvent(event);
  }

  override removeEventFromQueue(event: MatrixEvent): boolean {
    return this.queue.removeEventFromQueue(event);
  }
}
