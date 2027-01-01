import { getDefaultHighWaterMark } from "node:stream";
import { createPermitPool } from "openclaw/plugin-sdk/concurrency-runtime";
import { DEFAULT_CODEX_INFERENCE_REQUEST_MAX_MIB } from "./config-contracts.shared.js";

export const MAX_BODY_BYTES = DEFAULT_CODEX_INFERENCE_REQUEST_MAX_MIB * 1024 * 1024;
export const CODEX_INFERENCE_REQUEST_TOO_LARGE =
  "Request exceeds the maximum size accepted by the Codex inference relay";
export const MAX_UPLOADS = 16;
export const MAX_PENDING_REQUESTS = MAX_UPLOADS;

export function createUploadAdmission(maxQueuedBytes: number) {
  const permits = createPermitPool(MAX_UPLOADS);
  let outstanding = 0;
  let queuedBytes = 0;
  return async (signal: AbortSignal, deadlineAtMs: number, bytes = 0) => {
    const queued = outstanding >= MAX_UPLOADS;
    if (
      outstanding >= MAX_UPLOADS + MAX_PENDING_REQUESTS ||
      (queued && queuedBytes + bytes > maxQueuedBytes)
    ) {
      return null;
    }
    outstanding++;
    if (queued) {
      queuedBytes += bytes;
    }
    const releasePermit = await permits.acquire({ signal, deadlineAtMs });
    if (queued) {
      queuedBytes -= bytes;
    }
    let released = false;
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      outstanding--;
      releasePermit?.();
    };
    if (!releasePermit || signal.aborted) {
      release();
      return null;
    }
    return release;
  };
}

export function createUploadBody(bytes: Buffer, signal: AbortSignal, release: () => void) {
  const length = bytes.length;
  const chunkSize = getDefaultHighWaterMark(false);
  let remaining: Buffer | undefined = bytes;
  let offset = 0;
  const settle = () => {
    remaining = undefined;
    signal.removeEventListener("abort", settle);
    release();
  };
  signal.addEventListener("abort", settle, { once: true });
  if (signal.aborted) {
    settle();
  }
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        signal.throwIfAborted();
        if (!remaining || offset === length) {
          settle();
          controller.close();
          return;
        }
        const end = Math.min(offset + chunkSize, length);
        controller.enqueue(Uint8Array.from(remaining.subarray(offset, end)));
        offset = end;
      },
      cancel: settle,
    },
    { highWaterMark: 0 },
  );
  return { body, length, settle };
}

export function createRetryableUploadBody(bytes: Buffer, signal: AbortSignal, release: () => void) {
  let replay: Buffer | undefined = bytes;
  let firstActive = true;
  let uploaded = false;
  let active = createUploadBody(bytes, signal, () => {
    uploaded = true;
    if (firstActive && !replay) {
      release();
    }
  });
  return {
    body: active.body,
    length: active.length,
    commit() {
      replay = undefined;
      if (firstActive && uploaded) {
        release();
      }
    },
    retry() {
      signal.throwIfAborted();
      if (!replay) {
        throw new Error("Codex inference upload cannot be replayed");
      }
      firstActive = false;
      active.settle();
      active = createUploadBody(replay, signal, release);
      replay = undefined;
      return active.body;
    },
    settle() {
      replay = undefined;
      active.settle();
      release();
    },
  };
}
