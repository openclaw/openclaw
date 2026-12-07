import type { Readable } from "node:stream";
import { readByteStreamWithLimit } from "@openclaw/media-core/read-byte-stream-with-limit";
import { WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES } from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import { parseWorkerLaunchDescriptor, type WorkerLaunchDescriptor } from "./launch-descriptor.js";
import { parseWorkerProcessRequest } from "./worker-process-protocol.js";

export function workerInputBytes(raw: unknown, label: string): Buffer {
  if (typeof raw === "string" || raw instanceof Uint8Array) {
    return Buffer.from(raw);
  }
  throw new Error(`${label} input must be bytes`);
}

export async function readWorkerLaunchDescriptor(input: Readable): Promise<WorkerLaunchDescriptor> {
  const bytes = await readByteStreamWithLimit(
    input.map((chunk: unknown) => workerInputBytes(chunk, "worker launch descriptor")),
    {
      maxBytes: WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES,
      onOverflow: () => new Error("worker launch descriptor exceeds the protocol payload limit"),
    },
  );
  if (bytes.length === 0) {
    throw new Error("worker launch descriptor is required on stdin");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error("worker launch descriptor is not valid JSON", { cause: error });
  }
  return parseWorkerLaunchDescriptor(decoded);
}

/** Consume only the first managed frame; leave subsequent frames with the command owner. */
export async function readInitialWorkerRequest(input: Readable) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const raw of input.iterator({ destroyOnReturn: false })) {
    const chunk = workerInputBytes(raw, "managed worker");
    const newline = chunk.indexOf(10);
    const end = newline < 0 ? chunk.length : newline;
    size += end;
    if (size > WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES) {
      throw new Error("managed worker request exceeds the protocol payload limit");
    }
    chunks.push(chunk.subarray(0, end));
    if (newline >= 0) {
      if (newline + 1 < chunk.length) {
        input.unshift(chunk.subarray(newline + 1));
      }
      let decoded: unknown;
      try {
        decoded = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
      } catch {
        throw new Error("managed worker request is not valid JSON");
      }
      return parseWorkerProcessRequest(decoded);
    }
  }
  return undefined;
}
