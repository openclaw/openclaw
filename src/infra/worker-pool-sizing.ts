import { availableParallelism } from "node:os";
import type { DatabaseEngineSelection } from "./database-engine/types.js";
import { readProcessMemory } from "./host-memory.js";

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

// Transcript isolates retain their module graph plus up to eight SQLite readers.
// One foreground worker per lane keeps the aggregate bounded on busy hosts.
export const SESSION_TRANSCRIPT_FOREGROUND_WORKERS = 1;

const POSTGRES_SESSION_HISTORY_WORKERS = 4;

export function resolveSessionHistoryWorkerCount(
  selection: DatabaseEngineSelection | undefined,
): number {
  if (selection?.effectiveEngines.agent !== "postgres") {
    return SESSION_TRANSCRIPT_FOREGROUND_WORKERS;
  }
  return Math.min(POSTGRES_SESSION_HISTORY_WORKERS, 2 * resolveWorkerComputeLimit());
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
