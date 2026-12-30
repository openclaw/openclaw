import { createAbortError } from "../abort-signal.js";

export function throwIfAborted(abortSignal?: AbortSignal): void {
  if (abortSignal?.aborted) {
    throw createAbortError("Operation aborted");
  }
}
