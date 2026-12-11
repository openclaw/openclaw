import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { readCompletedCronDeliveryInDatabase } from "../../infra/delivery-queue-sqlite.kernel.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { resolveCronDeliveryMode } from "../delivery-defaults.js";
import type { CronJob } from "../types.js";
import { rowToCronJob } from "./row-codec.js";
import type { CronRunReceiptDatabase } from "./run-receipt-read.js";
import type { CronRunDeliveryReceipt, CronRunReceiptHandle } from "./run-receipt.types.js";
import { getCronStoreKysely } from "./schema.js";

type CronDeliverySnapshot = Pick<
  CronJob["state"],
  "lastDelivered" | "lastDeliveryStatus" | "lastDeliveryError"
>;

function matchesCronDeliveryRevision(job: CronJob, configRevision: string): boolean {
  return (
    resolveCronJobConfigRevision(job) === configRevision ||
    (job.schedule.kind === "at" &&
      !job.enabled &&
      job.state.oneShotEnded === true &&
      resolveCronJobConfigRevision({ ...job, enabled: true }) === configRevision)
  );
}

export function captureSupersededCronDelivery(
  database: EngineConnection,
  job: CronJob,
  receipt: CronRunDeliveryReceipt | undefined,
  confirmed: boolean,
): CronDeliverySnapshot | undefined {
  if (
    !confirmed ||
    !receipt ||
    (receipt.configRevision && matchesCronDeliveryRevision(job, receipt.configRevision))
  ) {
    return undefined;
  }
  const proof = readCompletedCronDeliveryInDatabase(database, receipt);
  if (!proof?.configRevision || matchesCronDeliveryRevision(job, proof.configRevision)) {
    return undefined;
  }
  return {
    lastDelivered: job.state.lastDelivered,
    lastDeliveryStatus: job.state.lastDeliveryStatus,
    lastDeliveryError: job.state.lastDeliveryError,
  };
}

function applyConfirmedCronDelivery(job: CronJob, receipt: CronRunDeliveryReceipt): boolean {
  const state = job.state;
  if (
    !receipt.configRevision ||
    state.lastRunAtMs !== receipt.startedAtMs ||
    (state.lastDelivered === true &&
      state.lastDeliveryStatus === "delivered" &&
      state.lastDeliveryError === undefined)
  ) {
    return false;
  }
  if (!matchesCronDeliveryRevision(job, receipt.configRevision)) {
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
  const row = executeSqliteQueryTakeFirstSync(
    database,
    getCronStoreKysely(database)
      .selectFrom("cron_jobs")
      .selectAll()
      .where("store_key", "=", receipt.storeKey)
      .where("job_id", "=", receipt.jobId),
  );
  const definition = row && safeParseJsonRecord(row.job_json);
  const state = row && safeParseJsonRecord(row.state_json);
  const job = row && definition && state ? rowToCronJob(row, definition) : undefined;
  if (!job || !applyConfirmedCronDelivery(job, receipt)) {
    return undefined;
  }
  executeSqliteQuerySync(
    database,
    getCronStoreKysely(database)
      .updateTable("cron_jobs")
      .set({ state_json: JSON.stringify(job.state) })
      .where("store_key", "=", receipt.storeKey)
      .where("job_id", "=", receipt.jobId),
  );
  return receipt.storeKey;
}

export function restoreCompletedCronDeliveryInDatabase(
  database: EngineConnection,
  job: CronJob,
  startedAtMs: number,
  expectedReceiptId: string | undefined,
  storeKey: string,
  supersededDelivery?: CronDeliverySnapshot,
): void {
  if (supersededDelivery) {
    if (job.state.lastDelivered === true || job.state.lastDeliveryStatus === "delivered") {
      Object.assign(job.state, supersededDelivery);
    }
    return;
  }
  if (
    !expectedReceiptId ||
    job.state.lastDelivered === true ||
    resolveCronDeliveryMode(job) !== "announce"
  ) {
    return;
  }
  const receipt = readCompletedCronDeliveryInDatabase(database, {
    receiptId: expectedReceiptId,
    storeKey,
    jobId: job.id,
    startedAtMs,
  });
  if (receipt) {
    applyConfirmedCronDelivery(job, receipt);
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
