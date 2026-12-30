import { AsyncLocalStorage } from "node:async_hooks";
import type { SqliteWorkerReservationObservation } from "../infra/worker-request-diagnostics.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  assertStoreWriterReleased,
  type StoreWriterQueue,
  type StoreWriterTiming,
} from "../shared/store-writer-queue.js";

export type AgentDatabaseWriteTiming = StoreWriterTiming & {
  operation?: "direct" | "worker" | "ordered-read";
  operationLabel?: string;
  /** Time spent yielding before admission. Included in queueWaitMs when the writer starts. */
  backgroundDeferralMs?: number;
  caller?: string;
  worker?: SqliteWorkerReservationObservation;
  holderAtEnqueue?: { operation: string; threadId?: number; heldMs: number };
};

export const postgresWriterIndices = [0, 1, 2] as const;

type PostgresWriterPool = {
  available: number[];
  waiting: Array<{ required?: number; grant: (index: number) => void }>;
};

export const agentDatabaseWriteAdmissionState = resolveGlobalSingleton(
  Symbol.for("openclaw.agentDatabaseWriteAdmission"),
  (): PostgresWriterPool & {
    queues: Map<
      string,
      StoreWriterQueue & {
        postgresWriters?: PostgresWriterPool;
        holders?: { timing: AgentDatabaseWriteTiming; keys?: readonly string[] }[];
      }
    >;
    acquisition?: Promise<void>;
    runningSessions: number;
    checkingLocks?: boolean;
    stalls: Map<number, () => number | undefined>;
    writer: AsyncLocalStorage<{
      index: number;
      active: boolean;
      onPostgresWait?: (pending: () => number | undefined) => void;
    }>;
  } => ({
    queues: new Map(),
    runningSessions: 0,
    stalls: new Map(),
    writer: new AsyncLocalStorage(),
    available: [...postgresWriterIndices],
    waiting: [],
  }),
);

export const SQLITE_SESSION_WRITER_QUEUES = agentDatabaseWriteAdmissionState.queues;

export function assertOpenClawAgentWriterReleased(operation: string): void {
  assertStoreWriterReleased(SQLITE_SESSION_WRITER_QUEUES, operation);
}
