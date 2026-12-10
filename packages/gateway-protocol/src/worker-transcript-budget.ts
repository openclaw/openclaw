import type {
  WorkerTranscriptCommitRequestFrame,
  WorkerTranscriptMessage,
} from "./schema/worker-admission.js";
import { WORKER_PROTOCOL_MAX_MEDIA_PAYLOAD_BYTES } from "./schema/worker-protocol-primitives.js";

export function isWorkerTranscriptFrameWithinBudget(
  frame: WorkerTranscriptCommitRequestFrame,
): boolean {
  try {
    return (
      Buffer.byteLength(JSON.stringify(frame), "utf8") <= WORKER_PROTOCOL_MAX_MEDIA_PAYLOAD_BYTES
    );
  } catch {
    return false;
  }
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
  } catch {
    // Match frame admission: an unserializable message cannot join the batch.
  }
  return batch;
}
