import type { DeliveryQueueDatabase } from "../../infra/delivery-queue-sqlite-bound.js";
import { inspectDeliveryQueueReceiptInDatabase } from "../../infra/delivery-queue-sqlite.kernel.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { OUTBOUND_EXECUTABLE_QUEUE_NAMES } from "../../infra/outbound/delivery-queue-namespaces.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db-contract.js";
import { DIRECT_CRON_DELIVERY_COMPLETION_RETENTION } from "../isolated-agent/delivery-dispatch-policy.js";
import { createCronExecutionId } from "../run-id.js";
import type { CronJob } from "../types.js";
import { loadedCronStoreFromRows, loadCronRows, updateCronRuntimeRow } from "./row-codec.js";
import type { CronRunReceiptDatabase } from "./run-receipt-read.js";
import type { CronRunReceiptHandle } from "./run-receipt.types.js";

function findCronDeliveryReceiptInDatabase(
  database: EngineConnection,
  locator: { jobId: string; runId: string },
) {
  const startedAt = Number(locator.runId.slice(`cron:${locator.jobId}:`.length));
  if (
    !Number.isSafeInteger(startedAt) ||
    locator.runId !== createCronExecutionId(locator.jobId, startedAt)
  ) {
    return undefined;
  }
  const receipts = executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<CronRunReceiptDatabase>(database)
      .selectFrom("cron_run_receipts")
      .select(["store_key", "job_id", "started_at_ms"])
      .where("job_id", "=", locator.jobId)
      .where("started_at_ms", "=", startedAt)
      .limit(2),
  ).rows;
  return receipts.length === 1 ? receipts[0] : undefined;
}

function applyConfirmedCronDelivery(job: CronJob, startedAtMs: number): boolean {
  if (
    job.state.lastRunAtMs !== startedAtMs ||
    (job.state.runningAtMs !== undefined && job.state.runningAtMs !== startedAtMs) ||
    (job.state.lastDelivered === true &&
      job.state.lastDeliveryStatus === "delivered" &&
      job.state.lastDeliveryError === undefined)
  ) {
    return false;
  }
  job.state.lastDelivered = true;
  job.state.lastDeliveryStatus = "delivered";
  delete job.state.lastDeliveryError;
  return true;
}

export function settleCronDeliveryInDatabase(
  database: EngineConnection,
  locator: { jobId: string; runId: string },
): string | undefined {
  const receipt = findCronDeliveryReceiptInDatabase(database, locator);
  if (!receipt) {
    return undefined;
  }
  const row = loadCronRows(database, receipt.store_key, new Set([receipt.job_id]))[0];
  const job = row ? loadedCronStoreFromRows([row]).store.jobs[0] : undefined;
  if (!job || !applyConfirmedCronDelivery(job, receipt.started_at_ms)) {
    return undefined;
  }
  updateCronRuntimeRow(database, receipt.store_key, job);
  return receipt.store_key;
}

export function restoreCompletedCronDeliveryInDatabase(
  database: OpenClawStateDatabase,
  storeKey: string,
  job: CronJob,
  startedAtMs: number,
): void {
  const runId = createCronExecutionId(job.id, startedAtMs);
  const receipt = findCronDeliveryReceiptInDatabase(database.db, { jobId: job.id, runId });
  if (receipt?.store_key !== storeKey) {
    return;
  }
  const prefix = `${DIRECT_CRON_DELIVERY_COMPLETION_RETENTION.idPrefix}${runId}`;
  const candidates = executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<DeliveryQueueDatabase>(database.db)
      .selectFrom("delivery_queue_entries")
      .select(["queue_name", "id"])
      .where("queue_name", "in", OUTBOUND_EXECUTABLE_QUEUE_NAMES)
      .where("id", ">=", `${prefix}:`)
      .where("id", "<", `${prefix};`)
      .where("status", "=", "completed"),
  ).rows;
  if (
    candidates.some(
      ({ queue_name, id }) =>
        inspectDeliveryQueueReceiptInDatabase(database, {
          queueName: queue_name,
          id,
          includePending: false,
        }).status === "completed",
    )
  ) {
    applyConfirmedCronDelivery(job, startedAtMs);
  }
}

export function hasCronRunDeliveryStartedInDatabase(
  database: EngineConnection,
  handle: CronRunReceiptHandle,
): boolean {
  return (
    executeSqliteQuerySync(
      database,
      getNodeSqliteKysely<CronRunReceiptDatabase>(database)
        .selectFrom("cron_run_receipts")
        .select("delivery_attempt_state")
        .where("receipt_id", "=", handle.receiptId),
    ).rows[0]?.delivery_attempt_state !== "not-started"
  );
}

/** Record possible delivery for restart diagnostics without deciding effect permissions. */
export function markCronDeliveryStartedInDatabase(params: {
  database: EngineConnection;
  handle: CronRunReceiptHandle;
}): void {
  executeSqliteQuerySync(
    params.database,
    getNodeSqliteKysely<CronRunReceiptDatabase>(params.database)
      .updateTable("cron_run_receipts")
      .set({ delivery_attempt_state: "started" })
      .where("receipt_id", "=", params.handle.receiptId)
      .where("status", "=", "running")
      .where("delivery_attempt_state", "!=", "started"),
  );
}
