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
import type { CronFailureNotificationDelivery, CronJob } from "../types.js";
import { resolveStaleSkillMarkerLegacyConfigRevision, rowToCronJob } from "./row-codec.js";
import type { CronRunReceiptDatabase } from "./run-receipt-read.js";
import type { CronRunDeliveryReceipt, CronRunReceiptHandle } from "./run-receipt.types.js";
import { getCronStoreKysely } from "./schema.js";

function matchesCronDeliveryRevision(
  job: CronJob,
  receipt: CronRunDeliveryReceipt,
  legacyConfigRevision?: string | null,
): boolean {
  const matches = (candidate: CronJob) =>
    resolveCronJobConfigRevision(candidate) === receipt.configRevision ||
    (legacyConfigRevision !== null &&
      legacyConfigRevision !== undefined &&
      receipt.configRevision === legacyConfigRevision) ||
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
  const row = executeSqliteQueryTakeFirstSync(
    database,
    getCronStoreKysely(database)
      .selectFrom("cron_jobs")
      .select(["job_json"])
      .where("store_key", "=", receipt.storeKey)
      .where("job_id", "=", receipt.jobId),
  );
  const definition = row ? safeParseJsonRecord(row.job_json) : null;
  const legacyConfigRevision = definition
    ? resolveStaleSkillMarkerLegacyConfigRevision(definition, job)
    : null;
  const delivered = matchesCronDeliveryRevision(job, proof, legacyConfigRevision);
  return { delivered, status: delivered ? "delivered" : "unknown" };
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
      .select(["job_id", "job_json", "state_json", "runtime_updated_at_ms", "updated_at"])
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
  if (
    !job ||
    !matchesCronDeliveryRevision(
      job,
      receipt,
      resolveStaleSkillMarkerLegacyConfigRevision(definition, job),
    )
  ) {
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
