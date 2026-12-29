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
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import type { CronFailureNotificationDelivery, CronJob, CronStoredJob } from "../types.js";
import { resolveStaleSkillMarkerCandidateRevision, rowToCronJob } from "./row-codec.js";
import type { CronRunReceiptDatabase } from "./run-receipt-read.js";
import type { CronRunDeliveryReceipt, CronRunReceiptHandle } from "./run-receipt.types.js";
import { getCronStoreKysely } from "./schema.js";

function matchesCronDeliveryRevision(
  job: CronJob,
  receipt: CronRunDeliveryReceipt,
  definition: Record<string, unknown> | null,
  authoritativeRevision: string | null,
): boolean {
  // Marker equivalence is evaluated for the exact candidate definition, so
  // the enabled state and delivery target sealed at enqueue must still
  // match; a prompt or destination edit after enqueue does not settle.
  const candidateMatches = (candidate: CronJob) => {
    const revision = resolveCronJobConfigRevision(candidate);
    return (
      revision === receipt.configRevision ||
      (authoritativeRevision !== null && revision === authoritativeRevision) ||
      (definition !== null &&
        resolveStaleSkillMarkerCandidateRevision(
          definition,
          job as CronStoredJob,
          candidate as CronStoredJob,
        ) === receipt.configRevision)
    );
  };
  const matches = (candidate: CronJob) =>
    candidateMatches(candidate) ||
    ((candidate.schedule.kind === "at" || candidate.trigger?.once === true) &&
      !candidate.enabled &&
      candidate.state.oneShotEnded === true &&
      receipt.scheduleActivatedAtMs !== undefined &&
      (candidate.state.scheduleActivatedAtMs ?? null) === receipt.scheduleActivatedAtMs &&
      candidateMatches({ ...candidate, enabled: true }));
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

// The run receipt row is migrated by job/run identity during stale-marker
// repair, so it stays authoritative for a queued report even after the
// marker itself has been stripped from the stored definition.
function readAuthoritativeReceiptRevision(
  database: EngineConnection,
  receipt: CronRunDeliveryReceipt,
): string | null {
  if (!tableExists(database, "cron_run_receipts")) {
    return null;
  }
  const row = executeSqliteQueryTakeFirstSync(
    database,
    getCronStoreKysely(database)
      .selectFrom("cron_run_receipts")
      .select(["config_revision"])
      .where("receipt_id", "=", receipt.receiptId)
      .where("store_key", "=", receipt.storeKey)
      .where("job_id", "=", receipt.jobId)
      .where("started_at_ms", "=", receipt.startedAtMs),
  );
  return row?.config_revision ?? null;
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
  const definition = row ? (safeParseJsonRecord(row.job_json) ?? null) : null;
  const delivered = matchesCronDeliveryRevision(
    job,
    proof,
    definition,
    readAuthoritativeReceiptRevision(database, proof),
  );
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
      definition ?? null,
      readAuthoritativeReceiptRevision(database, receipt),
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
