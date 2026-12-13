import { onTestFinished, vi } from "vitest";
import { MemoryIndexDatabase } from "./manager-database-context.js";

export function keepPublishedCacheDuplicates() {
  const spy = vi
    .spyOn(MemoryIndexDatabase.prototype, "retireEmbeddingCache")
    .mockResolvedValue(null);
  onTestFinished(() => spy.mockRestore());
  return spy;
}
