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

export const agentDatabaseWriteAdmissionState = resolveGlobalSingleton(
  Symbol.for("openclaw.agentDatabaseWriteAdmission"),
  (): {
    queues: Map<
      string,
      StoreWriterQueue & {
        holder?: AgentDatabaseWriteTiming;
        holders?: Set<AgentDatabaseWriteTiming>;
      }
    >;
    acquisition?: Promise<void>;
  } => ({
    queues: new Map(),
  }),
);

export const SQLITE_SESSION_WRITER_QUEUES = agentDatabaseWriteAdmissionState.queues;

export function assertOpenClawAgentWriterReleased(operation: string): void {
  assertStoreWriterReleased(SQLITE_SESSION_WRITER_QUEUES, operation);
}
