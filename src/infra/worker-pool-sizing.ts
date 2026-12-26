import { availableParallelism, totalmem } from "node:os";
import type { DatabaseEngineSelection } from "./database-engine/types.js";
import { readProcessMemory, readProcessMemoryLimitBytes } from "./host-memory.js";

export type WorkerPoolClass = "reader" | "file-reader" | "compute" | "writer" | "singleton";

export function resolveWorkerComputeLimit(): number {
  return Math.max(1, availableParallelism() - 1);
}

export function resolveWorkerPoolSize(kind: WorkerPoolClass): number {
  const cap = kind === "reader" || kind === "file-reader" ? 2 : kind === "compute" ? 4 : 1;
  return Math.min(cap, resolveWorkerComputeLimit());
}

export function resolveStateReadWorkerCount(): number {
  return Math.max(2, resolveWorkerPoolSize("reader"));
}

export const AGENT_DATABASE_PREFLIGHT_CONCURRENCY = 2;
export function resolveSqliteBrokerWorkerCount(): number {
  return 2;
}

export const SESSION_TRANSCRIPT_FOREGROUND_WORKERS = resolveWorkerPoolSize("reader");

const GIB = 1024 * 1024 * 1024;
const MEDIUM_SQLITE_HISTORY_MEMORY_BYTES = 16 * GIB;
const LARGE_SQLITE_HISTORY_MEMORY_BYTES = 64 * GIB;
const MEDIUM_SQLITE_HISTORY_WORKERS = 4;
const LARGE_SQLITE_HISTORY_WORKERS = 6;
const POSTGRES_SESSION_HISTORY_WORKERS = 4;

export function resolveSessionHistoryWorkerCount(
  selection: DatabaseEngineSelection | undefined,
): number {
  if (selection?.effectiveEngines.agent === "postgres") {
    return Math.min(POSTGRES_SESSION_HISTORY_WORKERS, 2 * resolveWorkerComputeLimit());
  }
  const base = resolveWorkerPoolSize("reader");
  const cpus = availableParallelism();
  if (cpus < 8) {
    return base;
  }
  const total = totalmem();
  const constrained = readProcessMemoryLimitBytes();
  const effectiveMemoryBytes = constrained > 0 ? Math.min(total, constrained) : total;
  if (cpus >= 16 && effectiveMemoryBytes >= LARGE_SQLITE_HISTORY_MEMORY_BYTES) {
    return Math.min(LARGE_SQLITE_HISTORY_WORKERS, resolveWorkerComputeLimit());
  }
  if (effectiveMemoryBytes >= MEDIUM_SQLITE_HISTORY_MEMORY_BYTES) {
    return Math.min(MEDIUM_SQLITE_HISTORY_WORKERS, resolveWorkerComputeLimit());
  }
  return base;
}

export function resolveUpdateHashWorkerCount(): number {
  if (process.versions.bun && process.platform === "linux") {
    return 0;
  }
  const available = readProcessMemory().availableBytes ?? 0;
  if (!Number.isSafeInteger(available) || available <= 0) {
    return 0;
  }
  return Math.max(
    0,
    Math.min(4, availableParallelism() - 1, Math.floor(available / 2 / (256 * 1024 * 1024))),
  );
}
