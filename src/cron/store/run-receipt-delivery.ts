import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { readCompletedCronDeliveryInDatabase } from "../../infra/delivery-queue-sqlite.kernel.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  readJsonPredicateScalar,
  scanJsonObjectFields,
} from "../../state/json-predicate-fields.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import type { CronFailureNotificationDelivery, CronJob, CronStoredJob } from "../types.js";
import {
  loadCronRows,
  loadedCronStoreFromRows,
  rebindRunReceipts,
  rowToCronJob,
  updateCronRuntimeRow,
} from "./row-codec.js";
import type { CronRunReceiptDatabase } from "./run-receipt-read.js";
import type {
  CronFailureAlertReceipt,
  CronRunDeliveryReceipt,
  CronRunReceiptHandle,
} from "./run-receipt.types.js";
import type { CronRuntimeMutationInputs } from "./runtime-worker.types.js";
import { getCronStoreKysely } from "./schema.js";

function matchesDeliveryRevision(db: EngineConnection, job: CronJob, sent: CronRunDeliveryReceipt) {
  const run = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<CronRunReceiptDatabase>(db)
      .selectFrom("cron_run_receipts")
      .select("config_revision as configRevision")
      .where("receipt_id", "=", sent.receiptId),
  );
  const receipt = { ...sent, ...run };
  const matches = (candidate: CronJob) =>
    resolveCronJobConfigRevision(candidate) === receipt.configRevision ||
    ((candidate.schedule.kind === "at" || candidate.trigger?.once === true) &&
      !candidate.enabled &&
      candidate.state.oneShotEnded === true &&
      receipt.scheduleActivatedAtMs !== undefined &&
      (candidate.state.scheduleActivatedAtMs ?? null) === receipt.scheduleActivatedAtMs &&
      resolveCronJobConfigRevision({ ...candidate, enabled: true }) === receipt.configRevision);
  if (matches(job)) {
    return true;
  }
  const target = receipt.resolvedTarget;
  return Boolean(
    target &&
    typeof target.requestedTo === "string" &&
    typeof target.canonicalTo === "string" &&
    job.delivery?.to === target.canonicalTo &&
    matches({ ...job, delivery: { ...job.delivery, to: target.requestedTo } }),
  );
}

export function resolveCompletedCronDeliveryInDatabase(
  database: EngineConnection,
  job: CronJob,
  receipt: CronRunDeliveryReceipt | undefined,
  capturedDelivered = false,
): CronFailureNotificationDelivery | undefined {
  if (!receipt) {
    return undefined;
  }
  const proof = readCompletedCronDeliveryInDatabase(database, receipt);
  if (!proof?.configRevision || (proof.directDelivery && capturedDelivered)) {
    return undefined;
  }
  const delivered = matchesDeliveryRevision(database, job, proof);
  return { delivered, status: delivered ? "delivered" : "unknown" };
}

export function ownsPendingFailureAlert(
  job: CronStoredJob,
  cycle: Pick<
    CronRuntimeMutationInputs["cron.recordFailureAlertOutcome"],
    "runAtMs" | "alertAtMs" | "notificationId"
  >,
): boolean {
  const { state } = job;
  return (
    (state.lastRunAtMs === cycle.runAtMs ||
      ((state.lastRunStatus === "skipped" ||
        state.lastRunStatus === "error" ||
        state.failureAlertIncident?.renewalAlert !== undefined) &&
        cycle.notificationId !== undefined &&
        cycle.alertAtMs !== undefined)) &&
    state.lastFailureAlertAtMs === cycle.alertAtMs &&
    state.lastFailureNotificationId === cycle.notificationId &&
    state.lastFailureNotificationDeliveryStatus === "unknown"
  );
}

export function settleRecoveredFailureAlertInDatabase(
  db: EngineConnection,
  receipt: CronFailureAlertReceipt,
): string | undefined {
  if (
    !receipt.notificationId ||
    !Number.isFinite(receipt.runAtMs) ||
    !Number.isFinite(receipt.alertAtMs)
  ) {
    return undefined;
  }
  const rows = loadCronRows(db, receipt.storeKey, new Set([receipt.jobId]));
  const job = loadedCronStoreFromRows(rows).store.jobs[0];
  if (!job || !ownsPendingFailureAlert(job, receipt)) {
    return undefined;
  }
  job.state.lastFailureNotificationDelivered = true;
  job.state.lastFailureNotificationDeliveryStatus = "delivered";
  delete job.state.lastFailureNotificationDeliveryError;
  updateCronRuntimeRow(db, receipt.storeKey, job);
  return receipt.storeKey;
}

export function settleCronDeliveryInDatabase(
  database: EngineConnection,
  receipt: CronRunDeliveryReceipt,
): string | undefined {
  if (!receipt.configRevision) {
    return undefined;
  }
  const row = executeSqliteQueryTakeFirstSync(
    database,
    getCronStoreKysely(database)
      .selectFrom("cron_jobs")
      .selectAll()
      .where("store_key", "=", receipt.storeKey)
      .where("job_id", "=", receipt.jobId),
  );
  if (!row) {
    return undefined;
  }
  const fields = scanJsonObjectFields(row.state_json, [
    "lastRunAtMs",
    "lastDelivered",
    "lastDeliveryStatus",
    "lastDeliveryError",
  ]);
  if (
    !fields.valid ||
    readJsonPredicateScalar(fields.last.get("lastRunAtMs")) !== receipt.startedAtMs ||
    (readJsonPredicateScalar(fields.last.get("lastDelivered")) === true &&
      readJsonPredicateScalar(fields.last.get("lastDeliveryStatus")) === "delivered" &&
      !fields.last.has("lastDeliveryError"))
  ) {
    return undefined;
  }
  const definition = safeParseJsonRecord(row.job_json);
  const job = definition && rowToCronJob(row, definition);
  if (job) {
    rebindRunReceipts(database, row, job);
  }
  if (!job || !matchesDeliveryRevision(database, job, receipt)) {
    return undefined;
  }
  job.state.lastDelivered = true;
  job.state.lastDeliveryStatus = "delivered";
  delete job.state.lastDeliveryError;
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
