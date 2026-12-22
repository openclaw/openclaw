import { readHostFreeMemoryBytes } from "../infra/host-memory.js";
import { resolveWorkerPoolSize } from "../infra/worker-pool-sizing.js";

const MEMORY_REBUILD_BUDGET_BYTES = 512 * 1024 * 1024;

export function resolveMemoryRebuildConcurrency(): number {
  const byMemory = Math.floor(readHostFreeMemoryBytes() / 2 / MEMORY_REBUILD_BUDGET_BYTES);
  return Math.max(1, Math.min(resolveWorkerPoolSize("compute"), byMemory));
}
