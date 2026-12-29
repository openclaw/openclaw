import type { DeliveryQueueCompletionRetention } from "../infra/delivery-queue-sqlite.types.js";

export const DIRECT_CRON_DELIVERY_COMPLETION_RETENTION = {
  idPrefix: "cron-direct-delivery:v1:",
  maxAgeMs: 24 * 60 * 60_000,
  maxEntries: 2_000,
} as const satisfies DeliveryQueueCompletionRetention;

export function createCronExecutionId(jobId: string, startedAt: number): string {
  return `cron:${jobId}:${startedAt}`;
}

export function createCronCurrentCompletionKey(runId: string): string {
  return `cron-current-completion:${runId}`;
}
