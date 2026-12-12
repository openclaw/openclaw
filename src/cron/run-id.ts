import type { DeliveryQueueCompletionRetention } from "../infra/delivery-queue-sqlite.types.js";

export const DIRECT_CRON_DELIVERY_COMPLETION_RETENTION = {
  idPrefix: "cron-direct-delivery:v1:",
  maxAgeMs: 24 * 60 * 60_000,
  maxEntries: 2_000,
} as const satisfies DeliveryQueueCompletionRetention;

/** Builds the stable diagnostic/session execution id for a single cron run. */
export function createCronExecutionId(jobId: string, startedAt: number): string {
  return `cron:${jobId}:${startedAt}`;
}
