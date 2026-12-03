import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB, UpdateRuns } from "../state/openclaw-state-db.generated.js";
import { jsonExtractText } from "./database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  sqliteStringSetEntries,
} from "./kysely-sync.js";
import type { EngineConnection } from "./sql-connection.js";
import { LEGACY_UPDATE_RUN_EXPIRED_REASON } from "./update-run-legacy-expiry.js";
import type {
  UpdateRunReconciliationCandidate,
  UpdateRunReconciliationInput,
} from "./update-run-reconciliation.types.js";
import { UPDATE_RECOVERY_KEY_PREFIX } from "./update-run-recovery-keys.js";
import { UpdateRunRecordSchema } from "./update-run-schema.js";

const JSON_FIELDS = [
  "origin",
  "target",
  "before",
  "after",
  "steps",
  "verification",
  "repair",
] as const;
export function decodeRun(row: UpdateRuns) {
  const metadata = Object.fromEntries(
    JSON_FIELDS.map((field) => [field, JSON.parse(row[`${field}_json`])]),
  );
  const record = UpdateRunRecordSchema.parse({
    ...metadata,
    runId: row.run_id,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    trigger: row.trigger,
    phase: row.phase,
    status: row.status,
    reason: row.reason,
    confirmedAtMs: row.confirmed_at_ms,
    finishedAtMs: row.finished_at_ms,
    downtimeMs: row.downtime_ms,
  });
  if (record.origin.admission) {
    record.admission = record.origin.admission;
  }
  if (record.verification.recovery?.serviceRestartSafe === false) {
    const dataAtRisk = record.steps.find((step) => step.step === "finalize:data-at-risk")
      ?.failureFacts?.[0]?.code;
    if (dataAtRisk) {
      record.verification.recovery.dataAtRisk = dataAtRisk;
    }
  }
  return record;
}

export function readUpdateRunRecord(db: EngineConnection, runId: string) {
  const query = getNodeSqliteKysely<Pick<DB, "update_runs">>(db)
    .selectFrom("update_runs")
    .selectAll()
    .where("run_id", "=", runId);
  const row = executeSqliteQueryTakeFirstSync(db, query);
  return row ? decodeRun(row) : undefined;
}

/** Read activity on the caller's connection so maintenance can fence its mutation. */
export function readActiveUpdateRun(db: EngineConnection) {
  return readUpdateRuns(db, { limit: 1, active: true })[0];
}

export function readLatestUpdateRun(db: EngineConnection) {
  return readUpdateRuns(db, { limit: 1 })[0];
}

/** A descriptor reserves its history for fenced recovery, even when its driver died.
 * Presence is exclusion only: corrupt or older evidence never grants cleanup authority. */
export function hasStoredUpdateRecovery(db: EngineConnection, runId: string): boolean {
  return (
    tableExists(db, "config_machine_state") &&
    Boolean(
      executeSqliteQueryTakeFirstSync(
        db,
        getNodeSqliteKysely<Pick<DB, "config_machine_state">>(db)
          .selectFrom("config_machine_state")
          .select("state_key")
          .where("state_key", "=", UPDATE_RECOVERY_KEY_PREFIX + runId),
      ),
    )
  );
}

export function readInterruptedUpdateCandidate(db: EngineConnection) {
  const run = readLatestUpdateRun(db);
  return run && !hasStoredUpdateRecovery(db, run.runId) ? run : undefined;
}

export type UpdateRunListInput = {
  limit?: number;
  active?: boolean;
  succeeded?: boolean;
  reason?: string;
  excludeReason?: string;
  includeRunId?: string;
  excludeRunIds?: readonly string[];
  completedStep?: string;
  pendingNotice?: boolean;
  before?: { createdAtMs: number; runId: string };
};

export function readUpdateRuns(db: EngineConnection, input: UpdateRunListInput) {
  if (!tableExists(db, "update_runs")) {
    return [];
  }
  let query = getNodeSqliteKysely<Pick<DB, "update_runs">>(db)
    .selectFrom("update_runs")
    .selectAll();
  if (input.active) {
    query = query.where("status", "=", "running");
  }
  if (input.succeeded) {
    query = query.where("status", "=", "succeeded");
  }
  if (input.pendingNotice) {
    query = query
      .where("status", "!=", "running")
      .where((eb) =>
        eb.or([
          eb(jsonExtractText(db, eb.ref("verification_json"), "noticeDelivered"), "is", null),
          eb(
            eb.cast<string>(
              jsonExtractText(db, eb.ref("verification_json"), "noticeDelivered"),
              "text",
            ),
            "not in",
            ["true", "1"],
          ),
        ]),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom(sqliteStringSetEntries(eb.ref("update_runs.steps_json")).as("step"))
              .select("step.key")
              .where((step) =>
                step.and([
                  step(jsonExtractText(db, step.ref("step.value"), "step"), "=", "notice:finished"),
                  step(jsonExtractText(db, step.ref("step.value"), "status"), "in", [
                    "completed",
                    "skipped",
                  ]),
                ]),
              ),
          ),
        ),
      );
  }
  const before = input.before;
  if (before) {
    query = query.where((eb) =>
      eb.or([
        eb("created_at_ms", "<", before.createdAtMs),
        eb.and([eb("created_at_ms", "=", before.createdAtMs), eb("run_id", "<", before.runId)]),
      ]),
    );
  }
  if (input.reason) {
    query = query.where("reason", "=", input.reason);
  }
  const excludeReason = input.excludeReason;
  if (excludeReason) {
    query = query.where((eb) =>
      eb.or([eb("reason", "is", null), eb("reason", "!=", excludeReason)]),
    );
  }
  if (input.excludeRunIds?.length) {
    query = query.where("run_id", "not in", input.excludeRunIds);
  }
  const completedStep = input.completedStep;
  if (completedStep) {
    // Match one recorded receipt before limiting rows; unrelated history cannot hide it.
    query = query.where((eb) =>
      eb.exists(
        eb
          .selectFrom(sqliteStringSetEntries(eb.ref("update_runs.steps_json")).as("step"))
          .select("step.key")
          .where((step) =>
            step.and([
              step(jsonExtractText(db, step.ref("step.value"), "step"), "=", completedStep),
              step(jsonExtractText(db, step.ref("step.value"), "status"), "=", "completed"),
            ]),
          ),
      ),
    );
  }
  const runs = executeSqliteQuerySync(
    db,
    query
      .orderBy("created_at_ms", "desc")
      .orderBy("run_id", "desc")
      .limit(Math.max(1, Math.min(100, Math.trunc(input.limit ?? 20)))),
  ).rows.map(decodeRun);
  // Restoration must retain its captured owner even after that row becomes terminal.
  if (input.includeRunId && !runs.some((run) => run.runId === input.includeRunId)) {
    const captured = readUpdateRunRecord(db, input.includeRunId);
    if (captured) {
      runs.push(captured);
    }
  }
  return runs;
}

export function canReconcileUpdateRunCandidates(
  candidates: UpdateRunReconciliationCandidate[],
  input: UpdateRunReconciliationInput,
): boolean {
  return (
    candidates.some(
      ({ rule }) =>
        rule &&
        (!input.legacyOnly || rule === LEGACY_UPDATE_RUN_EXPIRED_REASON) &&
        (!input.statusOnly ||
          rule === LEGACY_UPDATE_RUN_EXPIRED_REASON ||
          rule === "handoff-terminated"),
    ) &&
    !(input.explicit && candidates.some(({ record, rule }) => record.status === "running" && !rule))
  );
}

export function readUpdateRunStatusInDatabase(db: EngineConnection) {
  return { activeRun: readActiveUpdateRun(db), lastRun: readLatestUpdateRun(db) };
}

export function readUpdateRunHistoryStatusInDatabase(db: EngineConnection) {
  return {
    activeRun: readActiveUpdateRun(db),
    lastRun: readUpdateRuns(db, { limit: 1, excludeReason: "dry-run" })[0],
    expiredRun: readUpdateRuns(db, { limit: 1, reason: LEGACY_UPDATE_RUN_EXPIRED_REASON })[0],
  };
}
