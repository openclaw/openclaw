import {
  RastermillError,
  RastermillUnavailableError,
  type ImageInput,
  type Rastermill,
} from "rastermill";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import {
  createLocalImageProcessor,
  MAX_IMAGE_INPUT_PIXELS,
  type ImageProcessorPixelLimits,
} from "./image-processor-config.js";
import type {
  ImageProcessorOperation,
  ImageProcessorReply,
  ImageProcessorRequest,
} from "./image-processor.types.js";

const pool = new WorkerTaskPool<ImageProcessorRequest, ImageProcessorReply>({
  workerUrl: resolveRuntimeProcessEntrypointUrl("imageProcessor"),
  maxWorkers: 2,
  get burstIdleTimeoutMs() {
    return resolveTimeoutMs("media.image-processor.burst-idle", 5_000);
  },
  sharedCompute: true,
});

async function runImageTask(
  input: ImageInput,
  operation: ImageProcessorOperation,
  signal?: AbortSignal,
  limits?: ImageProcessorPixelLimits,
): Promise<ImageProcessorReply> {
  const reply = await pool.run(
    () => ({
      ...operation,
      ...(limits ? { limits } : {}),
      input: Uint8Array.from(input instanceof ArrayBuffer ? new Uint8Array(input) : input),
    }),
    {
      timeoutMs: resolveTimeoutMs("media.image-processor.image-task", 180_000),
      signal,
      inputBytes: input.byteLength,
      transferList: (request) => [request.input.buffer],
    },
  );
  if (reply.kind === "failed" && reply.code && !reply.unavailable) {
    reply.error = new RastermillError(reply.code, reply.error.message, { cause: reply.error });
  }
  return reply;
}

export function createImageProcessor(): Rastermill {
  return createImageProcessorWithPixelLimits({
    inputPixels: MAX_IMAGE_INPUT_PIXELS,
    outputPixels: MAX_IMAGE_INPUT_PIXELS,
  });
}

export function createImageProcessorWithPixelLimits(params: ImageProcessorPixelLimits): Rastermill {
  const limits = { inputPixels: params.inputPixels, outputPixels: params.outputPixels };
  const local = createLocalImageProcessor("auto", limits);
  const workerLimits =
    limits.inputPixels === MAX_IMAGE_INPUT_PIXELS && limits.outputPixels === MAX_IMAGE_INPUT_PIXELS
      ? undefined
      : limits;
  return {
    probe: (input) => local.probe(input),
    transparency: async (input) => {
      const reply = await runImageTask(input, { kind: "transparency" }, undefined, workerLimits);
      if (reply.kind === "failed") {
        throw reply.unavailable
          ? new RastermillUnavailableError("transparency", reply.error.message, [reply.error])
          : reply.error;
      }
      if (reply.kind !== "transparency") {
        throw new Error("Unexpected image worker result");
      }
      return reply.value;
    },
    encode: async (input, options) => {
      const { signal, ...workerOptions } = options ?? {};
      const reply = await runImageTask(
        input,
        { kind: "encode", options: workerOptions },
        signal,
        workerLimits,
      );
      signal?.throwIfAborted();
      if (reply.kind === "failed") {
        if (!reply.unavailable) {
          throw reply.error;
        }
        return local.encode(input, options);
      }
      if (reply.kind !== "encode") {
        throw new Error("Unexpected image worker result");
      }
      const { data, ...value } = reply.value;
      return { ...value, data: Buffer.from(data.buffer, data.byteOffset, data.byteLength) };
    },
  };
}

export async function convertBmpToPngWithWorker(input: Buffer): Promise<Buffer> {
  const reply = await runImageTask(input, { kind: "bmpToPng" });
  if (reply.kind === "failed") {
    throw reply.error;
  }
  if (reply.kind !== "bmpToPng") {
    throw new Error("Unexpected image worker result");
  }
  return Buffer.from(reply.value.buffer, reply.value.byteOffset, reply.value.byteLength);
}
