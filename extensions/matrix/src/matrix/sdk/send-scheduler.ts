import type { ISendEventResponse } from "matrix-js-sdk/lib/@types/requests.js";
import { ConnectionError, HTTPError } from "matrix-js-sdk/lib/http-api/index.js";
import { EventStatus } from "matrix-js-sdk/lib/models/event-status.js";
import type { MatrixEvent } from "matrix-js-sdk/lib/models/event.js";
import { MatrixScheduler } from "matrix-js-sdk/lib/scheduler.js";
import type { MatrixMessageWireDispatchGuards } from "./message-wire-dispatch.js";
import {
  captureMatrixSendCurrentness,
  withMatrixSendCurrentness,
  withoutMatrixSendCurrentness,
} from "./send-currentness.js";

type SendOutcome =
  | { kind: "sent"; result: ISendEventResponse }
  | { kind: "rejected"; error: unknown };

export class MatrixSendScheduler extends MatrixScheduler {
  private readonly senders = new WeakMap<MatrixEvent, () => void>();
  private readonly queue = new MatrixScheduler<SendOutcome>(
    this.retryAlgorithm,
    this.queueAlgorithm,
  );

  constructor(
    private readonly client: object,
    private readonly guards: MatrixMessageWireDispatchGuards,
  ) {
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
      let refusal: SendOutcome | undefined;
      try {
        // The SDK starts encryption at the head of the queue. Restore only this
        // sender's check so a retired caller cannot start key requests or stop a follower.
        const assertCurrent = this.senders.get(event);
        const check = () => {
          try {
            assertCurrent?.();
          } catch (error) {
            refusal = { kind: "rejected", error };
            if (event.status === EventStatus.ENCRYPTING) {
              // AbortError stops the SDK's key request retries. Keep the sender's
              // original error for the caller once preparation unwinds.
              throw new DOMException("Matrix send preparation canceled", "AbortError");
            }
            throw error;
          }
        };
        const send = () => processEvent(event);
        const result = assertCurrent
          ? await withMatrixSendCurrentness(this.client, check, send)
          : await withoutMatrixSendCurrentness(send);
        return { kind: "sent", result };
      } catch (error) {
        // SDK 45 prepares events inside the queue. A key request can fail with
        // the same error as a send, but must not clear other rooms’ messages.
        if (event.status === EventStatus.ENCRYPTING) {
          return refusal ?? { kind: "rejected", error };
        }
        if (
          !refusal &&
          !this.guards.wasCurrentnessRejected(event.getTxnId()) &&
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
    if (!queued) {
      return null;
    }
    // Capture the live room check too. It is installed after transaction registration
    // and can change while another room holds the queue.
    const assertCurrent = captureMatrixSendCurrentness(this.client);
    if (assertCurrent) {
      this.senders.set(event, assertCurrent);
    }
    return queued
      .then((outcome) => {
        if (outcome.kind === "rejected") {
          throw outcome.error;
        }
        return outcome.result;
      })
      .finally(() => this.senders.delete(event));
  }

  override getQueueForEvent(event: MatrixEvent): MatrixEvent[] | null {
    return this.queue.getQueueForEvent(event);
  }

  override removeEventFromQueue(event: MatrixEvent): boolean {
    // The SDK leaves a removed event's queue promise unsettled.
    const removed = this.queue.removeEventFromQueue(event);
    if (removed) {
      this.senders.delete(event);
    }
    return removed;
  }
}
