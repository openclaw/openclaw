import { MemoryRecallEmbeddingError, runWithTimeout } from "./embeddings.js";
import type { MemorySearchResult } from "./lancedb-store.js";

export function startMemoryRecall(params: {
  timeoutMs: number;
  embed: (timeoutMs: () => number) => Promise<number[]>;
  search: (vector: number[], timeoutMs: number) => Promise<MemorySearchResult[]>;
  beforeSearch?: () => void;
}) {
  let phase: "embedding" | "search" = "embedding";
  const result = runWithTimeout({
    timeoutMs: params.timeoutMs,
    task: async (deadlineAtMs) => {
      let vector: number[];
      try {
        vector = await params.embed(() =>
          Math.max(1, Math.floor(deadlineAtMs - performance.now())),
        );
      } catch (error) {
        throw new MemoryRecallEmbeddingError(error);
      }
      if (performance.now() >= deadlineAtMs) {
        return [];
      }
      params.beforeSearch?.();
      phase = "search";
      return await params.search(vector, Math.max(0, Math.floor(deadlineAtMs - performance.now())));
    },
  });
  return {
    result,
    get phase(): "embedding" | "search" {
      return phase;
    },
  };
}
