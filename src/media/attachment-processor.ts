import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import {
  prepareAttachment,
  type AttachmentInput,
  type PreparedAttachment,
} from "./attachment-processor.runtime.js";

const pool = new WorkerTaskPool<AttachmentInput, PreparedAttachment>({
  workerUrl: resolveRuntimeProcessEntrypointUrl("attachmentProcessor"),
  workerClass: "compute",
  sharedCompute: true,
});

export class AttachmentTooLargeError extends Error {}

export async function prepareMediaAttachment(
  input: AttachmentInput,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<PreparedAttachment> {
  signal?.throwIfAborted();
  const size =
    Math.floor((input.base64.length * 3) / 4) -
    (input.base64.endsWith("==") ? 2 : input.base64.endsWith("=") ? 1 : 0);
  if (size > maxBytes) {
    throw new AttachmentTooLargeError(
      `attachment ${input.label}: exceeds size limit (${size} > ${maxBytes} bytes)`,
    );
  }
  const result =
    input.base64.length < 256 * 1024
      ? await prepareAttachment(input)
      : await pool.run(input, {
          inputBytes: input.base64.length * 2,
          signal,
          timeoutMs: resolveTimeoutMs("media.attachment-processor.media-attachment", 180_000),
        });
  signal?.throwIfAborted();
  return result;
}
