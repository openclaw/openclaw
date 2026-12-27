import { AsyncLocalStorage } from "node:async_hooks";
import type { ISendEventResponse } from "matrix-js-sdk/lib/@types/requests.js";
import { ConnectionError, HTTPError } from "matrix-js-sdk/lib/http-api/index.js";
import { EventStatus } from "matrix-js-sdk/lib/models/event-status.js";
import type { MatrixEvent } from "matrix-js-sdk/lib/models/event.js";
import { MatrixScheduler } from "matrix-js-sdk/lib/scheduler.js";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import type { MatrixMessageWireDispatchGuards } from "./message-wire-dispatch.js";
import {
  captureMatrixSendContext,
  type MatrixSendCurrentnessCheck,
  withMatrixSendCurrentness,
} from "./send-currentness.js";

// The SDK records the rejection on the pending event. Only this refusal
// proves that the local echo never reached the network.
export class MatrixUnsentPlaintextError extends Error {}

type SendOutcome =
  | { kind: "sent"; result: ISendEventResponse }
  | { kind: "rejected"; error: unknown };

type QueueOutcome = SendOutcome | { kind: "draining"; completion: Promise<SendOutcome> };

export class MatrixSendScheduler extends MatrixScheduler {
  // Matrix deduplicates by request path as well as transaction ID. A redirect
  // or lost response must not let a resend switch to the encrypted endpoint.
  private readonly attemptedPlaintext = new WeakSet<MatrixEvent>();
  private readonly senders = new WeakMap<
    MatrixEvent,
    { resume: ReturnType<typeof AsyncLocalStorage.snapshot>; retry?: boolean }
  >();
  private readonly queue = new MatrixScheduler<QueueOutcome>((event, attempts, error) => {
    const delay = this.retryAlgorithm(event, attempts, error);
    // Only a retry within this enqueue reuses the dispatched ciphertext.
    // An explicit resend can already be encrypted, but starts a new enqueue.
    const queued = delay >= 0 && event ? this.senders.get(event) : undefined;
    if (queued) {
      queued.retry = true;
    }
    return delay;
  }, this.queueAlgorithm);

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
    const processInContext = async (
      event: MatrixEvent,
      sender: ReturnType<typeof captureMatrixSendContext>,
      retry = false,
    ): Promise<SendOutcome> => {
      let refusal: Extract<SendOutcome, { kind: "rejected" }> | undefined;
      const plaintext = sender?.plaintext;
      try {
        const check: MatrixSendCurrentnessCheck = (phase) => {
          try {
            sender?.assertCurrent(retry && event.isEncrypted() ? "encrypted-retry" : undefined);
            // A room can also change during the SDK's own async encryption check.
            // Refuse key sharing or dispatch for a message prepared as plaintext.
            if (
              plaintext &&
              (!plaintext.isCurrent() ||
                event.status === EventStatus.ENCRYPTING ||
                event.isEncrypted())
            ) {
              const message =
                "Matrix room encryption changed while the message was queued. Retry the send.";
              // A rate-limited attempt or a manual resend may already be on the server.
              if (!this.attemptedPlaintext.has(event) && !retry && event.error === null) {
                throw new MatrixUnsentPlaintextError(message);
              }
              throw new Error(message);
            }
            if (plaintext && phase === "dispatch") {
              this.attemptedPlaintext.add(event);
            }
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
        const send = async () => {
          if (plaintext) {
            await plaintext.refresh();
            check();
          } else if (this.attemptedPlaintext.has(event)) {
            throw new Error(
              "Matrix transaction already attempted as plaintext. Check delivery before sending again.",
            );
          }
          return processEvent(event);
        };
        const result = sender
          ? await withMatrixSendCurrentness(this.client, check, send, sender.abortSignal, plaintext)
          : await send();
        return { kind: "sent", result };
      } catch (error) {
        // SDK 45 prepares events inside the queue. A key request can fail with
        // the same error as a send, but must not clear other rooms’ messages.
        // The SDK wraps refusals inside its fetch function as connection errors.
        // Keep a proven unsent marker on the local echo for fresh media preparation.
        if (
          event.status === EventStatus.ENCRYPTING ||
          refusal?.error instanceof MatrixUnsentPlaintextError ||
          (refusal && sender?.abortSignal?.aborted)
        ) {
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
    };
    this.queue.setProcessFunction(async (event) => {
      const queued = this.senders.get(event);
      // Removal can race the SDK's processing microtask. The SDK already owns
      // settlement of a canceled send, so never start work for the removed event.
      if (!queued) {
        return { kind: "rejected", error: new Error("Matrix send left the queue") };
      }
      return queued.resume(async (): Promise<QueueOutcome> => {
        const sender = captureMatrixSendContext(this.client);
        const completion = processInContext(event, sender, queued.retry);
        try {
          return await racePromiseWithAbortSignal(completion, sender?.abortSignal);
        } catch (error) {
          if (!sender?.abortSignal?.aborted) {
            throw error;
          }
          // Key claims can include other devices and sleep between retries. Release
          // the queue without canceling shared work or making this transaction
          // reusable too early. A dispatched message still owns its receipt.
          return event.status === EventStatus.ENCRYPTING
            ? { kind: "draining", completion }
            : completion;
        }
      });
    });
  }

  override queueEvent(event: MatrixEvent): Promise<ISendEventResponse> | null {
    const queued = this.queue.queueEvent(event);
    if (!queued) {
      return null;
    }
    // SDK 45 starts encryption and retries in the first sender's promise chain.
    // Restore each caller's own room, monitor and request context, even when empty.
    this.senders.set(event, { resume: AsyncLocalStorage.snapshot() });
    return queued
      .then((entry) => (entry.kind === "draining" ? entry.completion : entry))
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
