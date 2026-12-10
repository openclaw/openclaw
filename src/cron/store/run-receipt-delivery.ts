import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db-contract.js";
import type { CronJob } from "../types.js";
import {
  confirmCronRunHistoryDeliveryInDatabase,
  hasCompletedCronDeliveryInDatabase,
} from "./run-history.kernel.js";
import type { CronRunReceiptDatabase } from "./run-receipt-read.js";
import type { CronRunDeliveryReceipt, CronRunReceiptHandle } from "./run-receipt.types.js";
import { getCronStoreKysely } from "./schema.js";

function applyConfirmedCronDelivery(
  state: CronJob["state"] | Record<string, unknown>,
  startedAtMs: number,
): boolean {
  if (
    state.lastRunAtMs !== startedAtMs ||
    (state.lastDelivered === true &&
      state.lastDeliveryStatus === "delivered" &&
      state.lastDeliveryError === undefined)
  ) {
    return false;
  }
  state.lastDelivered = true;
  state.lastDeliveryStatus = "delivered";
  delete state.lastDeliveryError;
  return true;
}

export function settleCronDeliveryInDatabase(
  database: EngineConnection,
  receipt: CronRunDeliveryReceipt,
): string | undefined {
  confirmCronRunHistoryDeliveryInDatabase(database, receipt);
  const row = executeSqliteQueryTakeFirstSync(
    database,
    getCronStoreKysely(database)
      .selectFrom("cron_jobs")
      .select(["store_key", "job_id", "state_json"])
      .where("store_key", "=", receipt.storeKey)
      .where("job_id", "=", receipt.jobId),
  );
  if (!row || row.store_key !== receipt.storeKey || row.job_id !== receipt.jobId) {
    return undefined;
  }
  const state = safeParseJsonRecord(row.state_json);
  if (!state || !applyConfirmedCronDelivery(state, receipt.startedAtMs)) {
    return undefined;
  }
  executeSqliteQuerySync(
    database,
    getCronStoreKysely(database)
      .updateTable("cron_jobs")
      .set({ state_json: JSON.stringify(state) })
      .where("store_key", "=", row.store_key)
      .where("job_id", "=", row.job_id),
  );
  return receipt.storeKey;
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
    applyConfirmedCronDelivery(job.state, startedAtMs);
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
