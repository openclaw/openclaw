import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import { jsonPickObject, jsonValid } from "../../infra/database-engine/json-values.js";
import {
  deliveryQueueEntriesQuery,
  inflateDeliveryQueueRow,
} from "../../infra/delivery-queue-sqlite-bound.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import { OUTBOUND_EXECUTABLE_QUEUE_NAMES } from "../../infra/outbound/delivery-queue-namespaces.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { normalizeSqliteNumber } from "../../infra/sqlite-number.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import { resolveCronCompletionStatus } from "../completion-status.js";
import {
  compareCronRunRecordsNewestFirst,
  cronRunRecordStoreKey,
  cronRunLogEntryToDetail,
  cronRunRecordToRunLogEntry,
  cronRunStorageStatus,
  isCronRunStatus,
  parseCronRunDetailJson,
  resolveCronRunRecordTimestamp,
} from "../run-history-detail.js";
import {
  createCronExecutionId,
  DIRECT_CRON_DELIVERY_COMPLETION_RETENTION,
  receiptIdFromCronRunId,
} from "../run-id.js";
import { publishCronRunHistoryChange } from "./run-history-changes.js";
import type { CronJsonValue, CronRunHistoryWrite, CronRunRecord } from "./run-history.types.js";
import type { CronRunReceiptWriteSchema } from "./run-receipt-write-admission.js";
import type { CronRunDeliveryReceipt } from "./run-receipt.types.js";

const query = (db: EngineConnection) =>
  getNodeSqliteKysely<
    Pick<DB, "task_runs" | "execution_owner_lifecycle_bindings" | "cron_run_receipts">
  >(db);
const RETENTION_MS = 7 * 24 * 60 * 60_000;
const LOST_RETENTION_MS = 24 * 60 * 60_000;
const CRON_HISTORY_KEEP_PER_JOB = 2000;

function validateRetainedEnum(value: string, allowed: readonly string[], label: string): void {
  if (!allowed.includes(value)) {
    throw new Error(`Invalid persisted task ${label}: ${JSON.stringify(value)}`);
  }
}

function normalizeCronRunTimestamps(record: CronRunRecord): CronRunRecord {
  const originalCreatedAt = record.createdAt;
  let createdAt = originalCreatedAt;
  let startedAt = record.startedAt;
  let endedAt = record.endedAt;
  let lastEventAt = record.lastEventAt;
  // Retain the old lifecycle floor and synthesize terminal times before recovery or pruning.
  for (const candidate of [startedAt, lastEventAt, endedAt]) {
    if (candidate !== undefined && candidate < createdAt) {
      createdAt = candidate;
    }
  }
  if (startedAt !== undefined) {
    startedAt = Math.max(startedAt, createdAt);
  }
  if (record.status !== "queued" && record.status !== "running") {
    endedAt ??= lastEventAt ?? originalCreatedAt;
  }
  if (endedAt !== undefined) {
    endedAt = Math.max(endedAt, startedAt ?? createdAt);
  }
  if (lastEventAt !== undefined) {
    lastEventAt = Math.max(lastEventAt, endedAt ?? startedAt ?? createdAt);
  }
  return { ...record, createdAt, startedAt, endedAt, lastEventAt };
}

type CronRunHistoryRow = Pick<
  DB["task_runs"],
  | "task_id"
  | "source_id"
  | "run_id"
  | "agent_id"
  | "child_session_key"
  | "created_at"
  | "started_at"
  | "ended_at"
  | "last_event_at"
  | "status"
  | "detail_json"
> &
  Partial<Pick<DB["task_runs"], "cleanup_after" | "error" | "terminal_summary">>;

/** Decode the selected run facts without adding a retention marker to passive history rows. */
export function decodeCronRunHistoryRow(row: CronRunHistoryRow): CronRunRecord {
  return normalizeCronRunTimestamps({
    id: row.task_id,
    jobId: row.source_id || null,
    runId: row.run_id || undefined,
    agentId: row.agent_id || undefined,
    sessionKey: row.child_session_key || undefined,
    createdAt: normalizeSqliteNumber(row.created_at) ?? 0,
    startedAt: normalizeSqliteNumber(row.started_at),
    endedAt: normalizeSqliteNumber(row.ended_at),
    lastEventAt: normalizeSqliteNumber(row.last_event_at),
    ...(Object.hasOwn(row, "cleanup_after") && {
      cleanupAfter: normalizeSqliteNumber(row.cleanup_after ?? null),
    }),
    status: row.status,
    error: row.error || undefined,
    summary: row.terminal_summary ?? undefined,
    detail: row.detail_json === null ? undefined : parseCronRunDetailJson(row.detail_json),
  });
}

/** Detail members the maintenance planner reads: `storeKey` groups rows, `kind` partitions retention. */
const CRON_RUN_PLANNING_DETAIL_KEYS = ["storeKey", "kind"];

/** Reads only Cron facts from the admitted released table, without restoring Tasks. */
function readCronRunRowsInDatabase(
  db: EngineConnection,
  jobId?: string,
  runId?: string,
  options?: {
    /**
     * Read only the facts maintenance plans on: identities, lifecycle, and the `storeKey`/`kind`
     * detail members that group and partition retention. Payloads stay in SQLite.
     */
    planningOnly?: boolean;
    /** Restrict the read to these task ids. */
    taskIds?: readonly string[];
  },
) {
  const planningOnly = options?.planningOnly === true;
  let select = query(db)
    .selectFrom("task_runs")
    .select((eb) => [
      "task_id",
      "source_id",
      "run_id",
      "agent_id",
      "child_session_key",
      "created_at",
      "started_at",
      "ended_at",
      "last_event_at",
      "cleanup_after",
      "status",
      "scope_kind",
      "delivery_status",
      "notify_policy",
      "terminal_outcome",
      "error",
      planningOnly
        ? /* kysely-allow-raw: Planning never reads the summary; keep the decoded row shape. */ sql<
            string | null
          >`NULL`.as("terminal_summary")
        : "terminal_summary",
      planningOnly
        ? /* kysely-allow-raw: Portable CASE bounds large JSON before it crosses the driver. */ sql<
            string | null
          >`CASE WHEN ${jsonValid(db, eb.ref("detail_json"))}
            THEN ${jsonPickObject(db, eb.ref("detail_json"), CRON_RUN_PLANNING_DETAIL_KEYS)} END`.as(
            "detail_json",
          )
        : "detail_json",
    ])
    .where("runtime", "=", "cron")
    .orderBy("created_at", "asc")
    .orderBy("task_id", "asc");
  if (jobId !== undefined) {
    select = select.where("source_id", "=", jobId);
  }
  if (runId !== undefined) {
    select = select.where("run_id", "=", runId);
  }
  if (options?.taskIds !== undefined) {
    select = select.where("task_id", "in", [...options.taskIds]);
  }
  const rows = executeSqliteQuerySync(db, select).rows;
  for (const row of rows) {
    // These released columns remain part of row admission even when Cron does not expose them.
    validateRetainedEnum(row.scope_kind, ["session", "system"], "scope kind");
    if (row.terminal_outcome !== null && row.terminal_outcome !== "") {
      validateRetainedEnum(row.terminal_outcome, ["succeeded", "blocked"], "terminal outcome");
    }
    validateRetainedEnum(
      row.status,
      ["queued", "running", "succeeded", "failed", "timed_out", "cancelled", "lost"],
      "status",
    );
    validateRetainedEnum(
      row.delivery_status,
      [
        "pending",
        "delivered",
        "session_queued",
        "failed",
        "dismissed",
        "parent_missing",
        "not_applicable",
      ],
      "delivery status",
    );
    validateRetainedEnum(
      row.notify_policy,
      ["done_only", "state_changes", "silent"],
      "notify policy",
    );
  }
  return rows;
}

export function readCronRunRecordsInDatabase(
  ...args: Parameters<typeof readCronRunRowsInDatabase>
): CronRunRecord[] {
  return readCronRunRowsInDatabase(...args).map(decodeCronRunHistoryRow);
}

export function hasCompletedCronDeliveryInDatabase(
  db: EngineConnection,
  owner: CronRunDeliveryReceipt,
): boolean {
  const prefix = `${DIRECT_CRON_DELIVERY_COMPLETION_RETENTION.idPrefix}${createCronExecutionId(owner.jobId, owner.startedAtMs)}`;
  return executeSqliteQuerySync(
    db,
    deliveryQueueEntriesQuery({ db }, OUTBOUND_EXECUTABLE_QUEUE_NAMES, "all")
      .where("id", ">=", `${prefix}:`)
      .where("id", "<", `${prefix};`)
      .where("status", "=", "completed")
      .where((eb) =>
        eb.or([
          eb("retention_max_age_ms", "is", null),
          eb("enqueued_at", ">=", eb(eb.val(Date.now()), "-", eb.ref("retention_max_age_ms"))),
        ]),
      ),
  ).rows.some((row) => {
    const receipt = inflateDeliveryQueueRow(row)?.cronRunReceipt;
    return (
      receipt?.receiptId === owner.receiptId &&
      receipt.storeKey === owner.storeKey &&
      receipt.jobId === owner.jobId &&
      receipt.startedAtMs === owner.startedAtMs
    );
  });
}

function confirmedCronDeliveryDetail(detail: CronJsonValue): CronJsonValue {
  if (!isRecord(detail) || detail.kind !== "cron-run") {
    return detail;
  }
  const confirmed: Record<string, CronJsonValue> = {
    ...detail,
    delivered: true,
    deliveryStatus: "delivered",
    completionStatus: resolveCronCompletionStatus({
      status: isCronRunStatus(detail.status) ? detail.status : undefined,
      deliveryStatus: "delivered",
    }),
    ...(isRecord(detail.delivery) ? { delivery: { ...detail.delivery, delivered: true } } : {}),
  };
  delete confirmed.deliveryError;
  return confirmed;
}

function confirmedCronDeliveryStorageStatus(
  status: string,
  detail: CronJsonValue | undefined,
): string {
  return status === "failed" && isRecord(detail) && detail.status === "ok"
    ? cronRunStorageStatus({ status: "ok", deliveryStatus: "delivered" })
    : status;
}

export function confirmCronRunHistoryDeliveryInDatabase(
  db: EngineConnection,
  owner: CronRunDeliveryReceipt,
): void {
  const runId = `${createCronExecutionId(owner.jobId, owner.startedAtMs)}:${owner.receiptId}`;
  const rows = executeSqliteQuerySync(
    db,
    query(db)
      .selectFrom("task_runs")
      .select(["task_id", "status", "detail_json"])
      .where("runtime", "=", "cron")
      .where("source_id", "=", owner.jobId)
      .where((eb) =>
        eb.or([
          eb("run_id", "=", runId),
          eb.and([eb("run_id", ">=", `${runId}:`), eb("run_id", "<", `${runId};`)]),
        ]),
      ),
  ).rows;
  for (const row of rows) {
    const detail = row.detail_json === null ? undefined : parseCronRunDetailJson(row.detail_json);
    const status = confirmedCronDeliveryStorageStatus(row.status, detail);
    if (
      !isRecord(detail) ||
      detail.kind !== "cron-run" ||
      detail.storeKey !== owner.storeKey ||
      (row.status === status &&
        detail.delivered === true &&
        detail.deliveryStatus === "delivered" &&
        detail.deliveryError === undefined &&
        (detail.status !== "ok" || detail.completionStatus === "succeeded") &&
        (!isRecord(detail.delivery) || detail.delivery.delivered === true))
    ) {
      continue;
    }
    executeSqliteQuerySync(
      db,
      query(db)
        .updateTable("task_runs")
        .set({ status, detail_json: JSON.stringify(confirmedCronDeliveryDetail(detail)) })
        .where("runtime", "=", "cron")
        .where("task_id", "=", row.task_id),
    );
    publishCronRunHistoryChange(db, "delivery-corrected");
  }
}

/** Caller owns the exact transaction. History never authorizes execution or receipt adoption. */
export function recordCronRunInDatabase(db: EngineConnection, input: CronRunHistoryWrite): void {
  let existing: CronRunRecord | undefined;
  let existingRow: CronRunHistoryRow | undefined;
  for (const row of readCronRunRowsInDatabase(db, input.jobId, input.runId)) {
    const record = decodeCronRunHistoryRow(row);
    if (
      record.runId === input.runId &&
      (cronRunRecordStoreKey(record) === input.storeKey ||
        (record.detail === undefined && record.runId === `cron:${input.jobId}:${input.startedAt}`))
    ) {
      existing = record;
      existingRow = row;
      break;
    }
  }
  const receiptId = receiptIdFromCronRunId(input.runId, input.jobId, input.startedAt);
  const delivered =
    isRecord(input.detail) &&
    input.detail.kind === "cron-run" &&
    ((isRecord(existing?.detail) && existing.detail.deliveryStatus === "delivered") ||
      (receiptId !== undefined &&
        hasCompletedCronDeliveryInDatabase(db, {
          receiptId,
          storeKey: input.storeKey,
          jobId: input.jobId,
          startedAtMs: input.startedAt,
        })));
  const status = delivered
    ? confirmedCronDeliveryStorageStatus(input.status, input.detail)
    : input.status;
  const previousStatus =
    delivered && existing
      ? confirmedCronDeliveryStorageStatus(existing.status, existing.detail)
      : existing?.status;
  if (
    existing?.endedAt !== undefined &&
    existing.status !== "lost" &&
    existing.status !== "cancelled" &&
    previousStatus !== status &&
    cronRunRecordToRunLogEntry(existing)
  ) {
    return;
  }
  const terminal = {
    child_session_key: input.sessionKey ?? null,
    status: existing?.status === "cancelled" ? "cancelled" : status,
    ended_at: input.endedAt,
    last_event_at: input.endedAt,
    cleanup_after: input.endedAt + RETENTION_MS,
    error: existing?.status === "cancelled" ? (existing.error ?? null) : (input.error ?? null),
    terminal_summary: input.summary ?? existing?.summary ?? null,
    detail_json: JSON.stringify(
      delivered ? confirmedCronDeliveryDetail(input.detail) : input.detail,
    ),
  };
  if (
    existingRow &&
    existingRow.child_session_key === terminal.child_session_key &&
    existingRow.status === terminal.status &&
    normalizeSqliteNumber(existingRow.ended_at) === terminal.ended_at &&
    normalizeSqliteNumber(existingRow.last_event_at) === terminal.last_event_at &&
    normalizeSqliteNumber(existingRow.cleanup_after ?? null) === terminal.cleanup_after &&
    (existingRow.error ?? null) === terminal.error &&
    (existingRow.terminal_summary ?? null) === terminal.terminal_summary &&
    existingRow.detail_json === terminal.detail_json
  ) {
    return;
  }
  if (existing) {
    executeSqliteQuerySync(
      db,
      query(db)
        .updateTable("task_runs")
        .set(terminal)
        .where("task_id", "=", existing.id)
        .where("runtime", "=", "cron"),
    );
  } else {
    executeSqliteQuerySync(
      db,
      query(db)
        .insertInto("task_runs")
        .values({
          task_id: randomUUID(),
          runtime: "cron",
          task_kind: "automation_run",
          requester_session_key: "",
          owner_key: "",
          scope_kind: "system",
          task: input.jobId,
          delivery_status: "not_applicable",
          notify_policy: "silent",
          source_id: input.jobId,
          agent_id: input.agentId ?? null,
          run_id: input.runId,
          created_at: input.startedAt,
          started_at: input.startedAt,
          ...terminal,
        }),
    );
  }
  publishCronRunHistoryChange(db);
}

/** Queue rejection is durable even if the host never receives the commit result. */
export function recordSkippedCronRequestInDatabase(
  db: EngineConnection,
  input: {
    storeKey: string;
    jobId: string;
    receiptId?: string;
    agentId?: string;
    startedAt: number;
    endedAt: number;
    error: string;
    nextRunAtMs?: number;
  },
): void {
  const requestRunId = input.receiptId
    ? executeSqliteQueryTakeFirstSync(
        db,
        query(db)
          .selectFrom("cron_run_receipts")
          .select("request_run_id")
          .where("receipt_id", "=", input.receiptId),
      )?.request_run_id
    : undefined;
  const discriminator = input.receiptId ?? "queued";
  const suffix = requestRunId && requestRunId !== discriminator ? `:${requestRunId}` : "";
  recordCronRunInDatabase(db, {
    ...input,
    runId: `${createCronExecutionId(input.jobId, input.startedAt)}:${discriminator}${suffix}`,
    status: "failed",
    detail: cronRunLogEntryToDetail(
      {
        ts: input.endedAt,
        jobId: input.jobId,
        action: "finished",
        status: "skipped",
        error: input.error,
        runId: requestRunId ?? undefined,
        runAtMs: input.startedAt,
        durationMs: 0,
        nextRunAtMs: input.nextRunAtMs,
      },
      { storeKey: input.storeKey },
    ),
  });
}

function cronRunHistoryExpiry(row: CronRunRecord): number {
  const defaultExpiry =
    resolveCronRunRecordTimestamp(row) + (row.status === "lost" ? LOST_RETENTION_MS : RETENTION_MS);
  return row.cleanupAfter === undefined
    ? defaultExpiry
    : row.status === "lost"
      ? Math.min(row.cleanupAfter, defaultExpiry)
      : row.cleanupAfter;
}

/** Same seven-day/lost-day and separate history/quiet-count bounds as released cron rows. */
function collectExpiredCronRunIds(records: readonly CronRunRecord[], now: number): Set<string> {
  const expired = new Set<string>();
  const partitions = new Map<string, CronRunRecord[]>();
  for (const row of records) {
    if (row.status === "queued" || row.status === "running") {
      continue;
    }
    const expiry = cronRunHistoryExpiry(row);
    if (now >= expiry) {
      expired.add(row.id);
    }
    // Released rows without a job identity retain only their time-based expiry.
    if (row.status === "lost" || !row.jobId) {
      continue;
    }
    const key = JSON.stringify([
      cronRunRecordStoreKey(row),
      row.jobId,
      isRecord(row.detail) && row.detail.kind === "cron-run",
    ]);
    const partition = partitions.get(key) ?? [];
    partition.push(row);
    partitions.set(key, partition);
  }
  for (const rows of partitions.values()) {
    rows.sort(compareCronRunRecordsNewestFirst);
    for (const row of rows.slice(CRON_HISTORY_KEEP_PER_JOB)) {
      expired.add(row.id);
    }
  }
  return expired;
}

function pruneCronRunHistoryInDatabase(
  db: EngineConnection,
  ids: readonly string[],
  schema: CronRunReceiptWriteSchema,
): number {
  for (let offset = 0; offset < ids.length; offset += 500) {
    const batch = ids.slice(offset, offset + 500);
    executeSqliteQuerySync(
      db,
      // Canonical task_delivery_state.task_id uses ON DELETE CASCADE on this admitted handle.
      query(db).deleteFrom("task_runs").where("runtime", "=", "cron").where("task_id", "in", batch),
    );
    if (schema.executionOwnerLifecycleBindings) {
      // Released Cron rows used task identities; receipt and retired-feature bindings are separate.
      executeSqliteQuerySync(
        db,
        query(db)
          .deleteFrom("execution_owner_lifecycle_bindings")
          .where("owner_kind", "=", "task")
          .where("owner_id", "in", batch),
      );
    }
  }
  return ids.length;
}

/** Plan synchronous maintenance on the serialized writer before opening a write transaction. */
export function planCronRunHistoryMaintenance(
  records: readonly CronRunRecord[],
  now: number,
  protectedJobIds: ReadonlySet<string>,
) {
  const key = (row: CronRunRecord) =>
    JSON.stringify([cronRunRecordStoreKey(row), row.jobId, row.runId]);
  const firstByRun = new Map<string, CronRunRecord>();
  for (const row of records) {
    if (row.jobId?.trim() && row.runId?.trim()) {
      const runKey = key(row);
      if (!firstByRun.has(runKey)) {
        firstByRun.set(runKey, row);
      }
    }
  }
  const reconciliations: CronRunRecord[] = [];
  for (const row of records) {
    const active = row.status === "queued" || row.status === "running";
    const recoverableLost =
      row.status === "lost" && row.error?.trim().toLowerCase().includes("backing session missing");
    if ((!active && !recoverableLost) || protectedJobIds.has(row.jobId?.trim() ?? "")) {
      continue;
    }
    // SQL supplies the former creation/id order. Unscoped rows match only other unscoped rows.
    const candidate = row.jobId?.trim() && row.runId?.trim() ? firstByRun.get(key(row)) : undefined;
    const recovery =
      candidate && ["succeeded", "failed", "timed_out", "cancelled"].includes(candidate.status)
        ? candidate
        : undefined;
    let next: CronRunRecord;
    if (recovery) {
      const endedAt = resolveCronRunRecordTimestamp(recovery);
      next = normalizeCronRunTimestamps({
        ...row,
        status: recovery.status,
        endedAt,
        lastEventAt: Math.max(row.lastEventAt ?? -Infinity, recovery.lastEventAt ?? endedAt),
        error: recovery.error,
        summary: recovery.summary ?? row.summary,
        detail: recovery.detail === undefined ? row.detail : recovery.detail,
      });
      next.cleanupAfter ??= resolveCronRunRecordTimestamp(next) + RETENTION_MS;
    } else {
      if (!active || now - (row.lastEventAt ?? row.startedAt ?? row.createdAt) < 5 * 60_000) {
        continue;
      }
      const endedAt = row.endedAt ?? now;
      const expiry = endedAt + LOST_RETENTION_MS;
      next = normalizeCronRunTimestamps({
        ...row,
        status: "lost",
        endedAt,
        lastEventAt: Math.max(now, row.lastEventAt ?? -Infinity),
        cleanupAfter: Math.min(row.cleanupAfter ?? expiry, expiry),
        error: row.error ?? "backing session missing",
      });
    }
    reconciliations.push(next);
  }
  const reconciledIds = new Set(reconciliations.map((row) => row.id));
  // Newly lost rows retain their first lost observation until the next sweep.
  const pruneCandidates = records.filter((row) => !reconciledIds.has(row.id));
  const expired = collectExpiredCronRunIds(pruneCandidates, now);
  let nextSweepAtMs = Infinity;
  for (const row of [...pruneCandidates, ...reconciliations]) {
    if (expired.has(row.id)) {
      continue;
    }
    const active = row.status === "queued" || row.status === "running";
    const deadline = active
      ? protectedJobIds.has(row.jobId?.trim() ?? "")
        ? now + 60_000
        : (row.lastEventAt ?? row.startedAt ?? row.createdAt) + 5 * 60_000
      : cronRunHistoryExpiry(row);
    nextSweepAtMs = Math.min(nextSweepAtMs, deadline);
  }
  return {
    reconciliations,
    pruneIds: [...expired],
    nextSweepAtMs: Number.isFinite(nextSweepAtMs) ? nextSweepAtMs : null,
  };
}

export function applyCronRunHistoryMaintenanceInDatabase(
  db: EngineConnection,
  plan: ReturnType<typeof planCronRunHistoryMaintenance>,
  schema: CronRunReceiptWriteSchema,
): { reconciled: number; pruned: number } {
  for (const next of plan.reconciliations) {
    executeSqliteQuerySync(
      db,
      query(db)
        .updateTable("task_runs")
        .set({
          status: next.status,
          created_at: next.createdAt,
          started_at: next.startedAt ?? null,
          ended_at: next.endedAt ?? null,
          last_event_at: next.lastEventAt ?? null,
          cleanup_after: next.cleanupAfter ?? null,
          error: next.error ?? null,
          terminal_summary: next.summary ?? null,
          detail_json: next.detail === undefined ? null : JSON.stringify(next.detail),
        })
        .where("runtime", "=", "cron")
        .where("task_id", "=", next.id),
    );
  }
  return {
    reconciled: plan.reconciliations.length,
    pruned: pruneCronRunHistoryInDatabase(db, plan.pruneIds, schema),
  };
}
