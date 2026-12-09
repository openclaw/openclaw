import { Value } from "typebox/value";
import {
  WorkerTranscriptCommitRequestFrameSchema,
  type WorkerTranscriptCommitRequestFrame,
  type WorkerTranscriptMessage,
} from "./schema/worker-admission.js";
import {
  checkWorkerProtocolJson,
  WORKER_PROTOCOL_MAX_MEDIA_PAYLOAD_BYTES,
} from "./schema/worker-protocol-primitives.js";
import { isWorkerTextFrameWithinBudget } from "./worker-text-budget.js";

// Keep the text-budget API on this module for existing importers; the core lives in the leaf
// `worker-text-budget.ts` so `worker-inference.ts` can use it without a cycle through
// `worker-admission.ts`.
export { isWorkerTextFrameWithinBudget } from "./worker-text-budget.js";

export function isWorkerTranscriptFrameWithinBudget(
  frame: WorkerTranscriptCommitRequestFrame,
): boolean {
  return (
    !checkWorkerProtocolJson(frame) &&
    Value.Check(WorkerTranscriptCommitRequestFrameSchema, frame) &&
    isWorkerTextFrameWithinBudget(frame, { messages: frame.params.messages, residual: "context" })
  );
}

function isTranscriptBatchWithinTextBudget(
  frame: WorkerTranscriptCommitRequestFrame,
  messages: WorkerTranscriptMessage[],
): boolean {
  return isWorkerTextFrameWithinBudget(
    { ...frame, params: { ...frame.params, messages } },
    { messages, residual: "context" },
  );
}

export function takeFittingWorkerTranscriptBatch(
  frame: WorkerTranscriptCommitRequestFrame,
): WorkerTranscriptMessage[] {
  const batch: WorkerTranscriptMessage[] = [];
  try {
    let bytes = Buffer.byteLength(
      JSON.stringify({ ...frame, params: { ...frame.params, messages: [] } }),
      "utf8",
    );
    for (const message of frame.params.messages) {
      // JSON messages contribute their own bytes plus the comma between array entries.
      bytes += Buffer.byteLength(JSON.stringify(message), "utf8") + (batch.length > 0 ? 1 : 0);
      if (bytes > WORKER_PROTOCOL_MAX_MEDIA_PAYLOAD_BYTES) {
        break;
      }
      batch.push(message);
    }
    // The Gateway also admits a transcript frame only within the worker text budget (per-message
    // and context text, replay, non-image and residual ceilings). Every budget term grows with the
    // prefix, so keep the longest transport-fitting prefix that also passes it.
    if (batch.length > 0 && !isTranscriptBatchWithinTextBudget(frame, batch)) {
      let fits = 0;
      let exceeds = batch.length;
      while (exceeds - fits > 1) {
        const middle = Math.floor((fits + exceeds) / 2);
        if (isTranscriptBatchWithinTextBudget(frame, batch.slice(0, middle))) {
          fits = middle;
        } else {
          exceeds = middle;
        }
      }
      batch.length = fits;
    }
  } catch {
    // Match frame admission: an unserializable message cannot join the batch.
  }
  return batch;
}
