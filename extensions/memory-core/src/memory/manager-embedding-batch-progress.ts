import type { MemoryEmbeddingProvider } from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { createSubsystemLogger } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { EMBEDDING_TIMEOUTS_MS } from "./paused-deadline.js";

const log = createSubsystemLogger("memory");

/** Logs an inline embedding batch start; the returned stop ends its slow-batch warning. */
export function trackEmbeddingBatch(params: {
  provider: MemoryEmbeddingProvider;
  label: string;
  items: readonly unknown[];
  timeoutMs: number;
}): () => void {
  const { provider, label, items, timeoutMs } = params;
  log.debug(`memory embeddings: ${label} start`, {
    provider: provider.id,
    items: items.length,
    timeoutMs,
  });
  // A budget past the remote default (Ollama: 10 min) holds the sync slot for all
  // indexing, so a hung request needs a visible line before its timeout fires.
  const slowAfterMs = EMBEDDING_TIMEOUTS_MS.batch.remote;
  if (timeoutMs <= slowAfterMs) {
    return () => {};
  }
  const timer = setTimeout(() => {
    log.warn(
      `memory embeddings: ${provider.id} ${label} (${items.length} ${items.length === 1 ? "input" : "inputs"}) still running after ${Math.round(slowAfterMs / 1000)}s; memory indexing waits until it finishes or times out after ${Math.round(timeoutMs / 1000)}s. Check that ${provider.id} is responding.`,
    );
  }, slowAfterMs);
  return () => clearTimeout(timer);
}
