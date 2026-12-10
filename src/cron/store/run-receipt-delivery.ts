import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db-contract.js";
import type { CronJob } from "../types.js";
import { loadedCronStoreFromRows, loadCronRows, updateCronRuntimeRow } from "./row-codec.js";
import {
  confirmCronRunHistoryDeliveryInDatabase,
  hasCompletedCronDeliveryInDatabase,
} from "./run-history.kernel.js";
import type { CronRunReceiptDatabase } from "./run-receipt-read.js";
import type { CronRunReceiptHandle } from "./run-receipt.types.js";

function applyConfirmedCronDelivery(job: CronJob, startedAtMs: number): boolean {
  if (
    job.state.lastRunAtMs !== startedAtMs ||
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
  cronRunReceiptId: string,
): string | undefined {
  const receipt = executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<CronRunReceiptDatabase>(database)
      .selectFrom("cron_run_receipts")
      .select(["store_key", "job_id", "started_at_ms"])
      .where("receipt_id", "=", cronRunReceiptId),
  ).rows[0];
  if (!receipt) {
    return undefined;
  }
  confirmCronRunHistoryDeliveryInDatabase(database, {
    receiptId: cronRunReceiptId,
    storeKey: receipt.store_key,
    jobId: receipt.job_id,
    startedAtMs: receipt.started_at_ms,
  });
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
  job: CronJob,
  startedAtMs: number,
  expectedReceiptId: string | undefined,
  storeKey: string,
): void {
  if (
    expectedReceiptId &&
    hasCompletedCronDeliveryInDatabase(database.db, {
      receiptId: expectedReceiptId,
      storeKey,
      jobId: job.id,
      startedAtMs,
    })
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
