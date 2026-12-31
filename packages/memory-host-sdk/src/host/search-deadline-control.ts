import type {
  EmbeddingDeadlineControl,
  EmbeddingDeadlineControlOptions,
} from "../../../../src/plugins/embedding-provider-runtime-types.js";

export { EMBEDDING_DEADLINE_CONTROL as MEMORY_SEARCH_DEADLINE_CONTROL } from "../../../../src/plugins/embedding-provider-runtime-types.js";

type MemorySearchDeadlineControlAction = "pause" | "resume";

export type MemorySearchDeadlineControl = EmbeddingDeadlineControl;

export type MemorySearchDeadlineControlOptions = EmbeddingDeadlineControlOptions;

export function createMemorySearchDeadlineControl(): MemorySearchDeadlineControl {
  let depth = 0;
  const listeners = new Set<(action: MemorySearchDeadlineControlAction) => void>();
  const committed = new Set<(action: MemorySearchDeadlineControlAction) => void>();
  return {
    report(action) {
      if (action === "pause") {
        depth += 1;
        if (depth !== 1) {
          return;
        }
      } else if (depth === 0 || --depth !== 0) {
        return;
      }
      for (const listener of listeners) {
        listener(action === "pause" ? "pause" : "resume");
      }
    },
    subscribe(listener) {
      const added = !listeners.has(listener);
      listeners.add(listener);
      if (depth > 0) {
        try {
          listener("pause");
        } catch (error) {
          if (added && !committed.has(listener)) {
            listeners.delete(listener);
          }
          throw error;
        }
      }
      if (listeners.has(listener)) {
        committed.add(listener);
      }
      return () => {
        listeners.delete(listener);
        committed.delete(listener);
      };
    },
  };
}
