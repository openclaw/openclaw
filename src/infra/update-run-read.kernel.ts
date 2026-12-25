import type { ExpressionBuilder } from "kysely";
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

export function readActiveUpdateRun(db: EngineConnection) {
  return readUpdateRuns(db, { limit: 1, active: true })[0];
}

export function readLatestUpdateRun(db: EngineConnection) {
  return readUpdateRuns(db, { limit: 1 })[0];
}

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
  // Omit standalone repairs, which run no installation step.
  excludeRepairs?: boolean;
  installedRelease?: { version: string; buildId?: string | null };
  // Omit runs that ended before the update started: a skipped `requested` step, or a
  // refusal because another update held the lock (recorded as failed).
  started?: boolean;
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
  const hasStep = (
    eb: ExpressionBuilder<Pick<DB, "update_runs">, "update_runs">,
    name: string,
    status?: string,
  ) =>
    eb.exists(
      eb
        .selectFrom(sqliteStringSetEntries(eb.ref("update_runs.steps_json")).as("step"))
        .select("step.key")
        .where((step) =>
          step.and([
            step(jsonExtractText(db, step.ref("step.value"), "step"), "=", name),
            ...(status
              ? [step(jsonExtractText(db, step.ref("step.value"), "status"), "=", status)]
              : []),
          ]),
        ),
    );
  const completedStep = input.completedStep;
  if (completedStep) {
    query = query.where((eb) => hasStep(eb, completedStep, "completed"));
  }
  const release = input.installedRelease;
  if (release) {
    query = query.where((eb) => {
      const buildId = jsonExtractText(db, eb.ref("after_json"), "buildId");
      return eb.and([
        eb(jsonExtractText(db, eb.ref("after_json"), "version"), "=", release.version),
        eb.or([
          eb(buildId, "is", null),
          eb(buildId, "=", ""),
          ...(release.buildId ? [eb(buildId, "=", release.buildId)] : []),
        ]),
      ]);
    });
  }
  if (input.excludeRepairs) {
    query = query.where((eb) =>
      eb.or([eb.not(hasStep(eb, "repairing")), hasStep(eb, "staging"), hasStep(eb, "validating")]),
    );
  }
  if (input.started) {
    query = query.where((eb) =>
      eb.and([
        eb.or([eb("reason", "is", null), eb("reason", "!=", "update-running")]),
        eb.not(hasStep(eb, "requested", "skipped")),
      ]),
    );
  }
  const runs = executeSqliteQuerySync(
    db,
    query
      .orderBy("created_at_ms", "desc")
      .orderBy("run_id", "desc")
      .limit(Math.max(1, Math.min(100, Math.trunc(input.limit ?? 20)))),
  ).rows.map(decodeRun);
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

export function readUpdateRunHistoryStatusInDatabase(db: EngineConnection) {
  return {
    activeRun: readActiveUpdateRun(db),
    lastRun: readUpdateRuns(db, { limit: 1, excludeReason: "dry-run", started: true })[0],
    expiredRun: readUpdateRuns(db, { limit: 1, reason: LEGACY_UPDATE_RUN_EXPIRED_REASON })[0],
  };
}
