import { createHash } from "node:crypto";
import type { DeliveryQueueCompletionRetention } from "../infra/delivery-queue-sqlite.types.js";

export const DIRECT_CRON_DELIVERY_COMPLETION_RETENTION = {
  idPrefix: "cron-direct-delivery:v1:",
  maxAgeMs: 24 * 60 * 60_000,
  maxEntries: 2_000,
} as const satisfies DeliveryQueueCompletionRetention;

export function createCronExecutionId(jobId: string, startedAt: number): string {
  return `cron:${jobId}:${startedAt}`;
}

/** The identity a running automation may read about itself. */
export type CronSelfExecution = Readonly<{ executionId: string; startedAtMs: number }>;

/**
 * Names the running occurrence without its receipt. A receipt embeds the store
 * key, a filesystem path, so it never reaches the model. A one-way digest of the
 * receipt keeps two runs that start in the same millisecond apart, and a reader
 * holding the run history recomputes it from the recorded run id's receipt segment.
 */
export function createCronSelfExecution(job: {
  id: string;
  state: { runningAtMs?: number; runningReceiptId?: string };
}): CronSelfExecution | undefined {
  const startedAtMs = job.state.runningAtMs;
  const receiptId = job.state.runningReceiptId?.trim();
  if (typeof startedAtMs !== "number" || !Number.isSafeInteger(startedAtMs) || !receiptId) {
    return undefined;
  }
  return {
    executionId: `${createCronExecutionId(job.id, startedAtMs)}:${digestCronReceiptId(receiptId)}`,
    startedAtMs,
  };
}

/** The receipt digest a self execution id carries; 128 bits of SHA-256, base64url. */
export function digestCronReceiptId(receiptId: string): string {
  return createHash("sha256").update(receiptId).digest("base64url").slice(0, 22);
}

/** Spreads a running job's self execution into its invocation record, when it has one. */
export function cronSelfExecutionEntry(job: Parameters<typeof createCronSelfExecution>[0]): {
  execution?: CronSelfExecution;
} {
  const execution = createCronSelfExecution(job);
  return execution ? { execution } : {};
}
