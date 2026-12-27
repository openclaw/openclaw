import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";

export function resolveMemoryCorpusTimeoutMs(cfg?: OpenClawConfig): number {
  return resolveTimeoutMs("plugin.memory-core.corpus", 30_000, cfg);
}

export function resolveMemorySearchAbortError(signal: AbortSignal): Error {
  const { reason } = signal;
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(typeof reason === "string" ? reason : "memory search aborted");
}

const memorySearchDeadlineErrors = new WeakSet<object>();

export function createMemorySearchDeadlineError(message: string): Error {
  const error = new Error(message);
  memorySearchDeadlineErrors.add(error);
  return error;
}

export function isMemorySearchDeadlineError(error: unknown): boolean {
  return typeof error === "object" && error !== null && memorySearchDeadlineErrors.has(error);
}
