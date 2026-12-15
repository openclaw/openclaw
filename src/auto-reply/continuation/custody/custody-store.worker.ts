import { isRecord } from "@openclaw/normalization-core/record-coerce";
// Continuation custody store: the only SQL owner of `continuation_records`
// (RFC docs/design/continue-work-signal-v2.md §5.4.2-§5.4.3, Q1 = E). Every
// write runs inside one synchronous state write transaction in the shared
// state worker. Each operation validates every precondition before its first
// write, so a refusal commits nothing and a thrown write rolls the whole
// transaction back.
import { deliveryQueueEntriesQuery } from "../../../infra/delivery-queue-sqlite-bound.js";
import { executeSqliteQuerySync } from "../../../infra/kysely-sync.js";
import { SESSION_DELIVERY_QUEUE_NAME } from "../../../infra/session-delivery-queue.records.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../../infra/sql-connection.js";
import { createSqliteSchemaEnsurer } from "../../../infra/sqlite-schema-ensure.js";
import { getAdmittedSqliteSchemaFacts } from "../../../infra/sqlite-schema-facts.js";
import { requestSqliteWorkerOperationAdmission } from "../../../infra/sqlite-worker-operation-admission.js";
import {
  formatContinuationChildRunId,
  type ContinuationSpawnAttempt,
} from "../../../shared/continuation-run-key.js";
import type { OpenClawStateDatabase } from "../../../state/openclaw-state-db-contract.js";
import { tableExists, tableHasColumn } from "../../../state/openclaw-state-db-schema-helpers.js";
import { runOpenClawStateWriteTransaction } from "../../../state/openclaw-state-db.js";
import { getOpenClawStateFeatureSchemaSql } from "../../../state/openclaw-state-feature-schema.js";
import type { WorkerOperationContext } from "../../../state/worker-operation-registry.js";
import {
  annotateFoldCohortInDatabase,
  claimFoldPaymentInDatabase,
  listFoldCohortsInDatabase,
  pruneOrphanFoldCohortsInDatabase,
  readBoundUnpaidCohorts,
  releaseFoldPaymentInDatabase,
  settleFoldPaymentInDatabase,
} from "./custody-fold-cohorts.kernel.js";
import {
  CONTINUATION_SPAWN_FAILURE_PHASES,
  continuationBracketDelegateRecordId,
} from "./custody-record-codec.js";
import {
  CONTINUATION_FOLD_COHORT_MEMBERS_TABLE,
  CONTINUATION_FOLD_COHORT_TARGETS_TABLE,
  CONTINUATION_FOLD_COHORTS_TABLE,
  CONTINUATION_RECORDS_TABLE,
  casCheck,
  commitFacts,
  custodyDb,
  insertRecord,
  LIVE_STATUSES,
  newRecord,
  planPatch,
  planReleasedAttachment,
  readRecord,
  selectRecords,
  validateNewRecord,
  writePlanned,
  writeRecord,
  type Planned,
} from "./custody-store.kernel.js";
import type {
  ContinuationAttemptFailureInput,
  ContinuationClaimResult,
  ContinuationCreateResult,
  ContinuationDeleteResult,
  ContinuationElection,
  ContinuationElectionResult,
  ContinuationPruneResult,
  ContinuationRecord,
  ContinuationRecordQuery,
  ContinuationRecordUpdate,
  ContinuationUpdateResult,
  NewContinuationRecord,
} from "./custody-store.types.js";
import type { ContinuationCustodyWorkerOperations } from "./custody-store.worker-contract.js";
import {
  quarantineContinuationRecordInDatabase,
  reconcileContinuationQuarantineInDatabase,
  releaseContinuationPostCompactionInDatabase,
  settleContinuationNoticeInDatabase,
} from "./custody-store.worker-handoffs.js";
const CONTINUATION_FOLD_MEMBERS_INDEX = "idx_continuation_fold_cohort_members_cohort";

const installContinuationCustodySchema = createSqliteSchemaEnsurer(
  () =>
    getOpenClawStateFeatureSchemaSql(CONTINUATION_RECORDS_TABLE, {
      endMarker:
        "  amount_unknown INTEGER NOT NULL DEFAULT 0 CHECK (amount_unknown IN (0, 1)),\n  target_agent_id TEXT\n) STRICT, WITHOUT ROWID;\n",
      errorMessage: "Canonical state schema markers are missing for continuation_records",
    }),
  {
    tables: [
      CONTINUATION_RECORDS_TABLE,
      CONTINUATION_FOLD_COHORTS_TABLE,
      CONTINUATION_FOLD_COHORT_MEMBERS_TABLE,
      CONTINUATION_FOLD_COHORT_TARGETS_TABLE,
    ],
    indexes: [CONTINUATION_FOLD_MEMBERS_INDEX],
  },
);

/**
 * Creates the canonical first-use table and indexes once per database handle,
 * before the first custody write transaction. Reads never create it. Refuses a
 * partial fold-cohort side table instead of silently repairing it.
 */
export function ensureContinuationCustodySchema(
  database: EngineConnection,
  runWrite?: (install: (database: EngineConnection) => void) => void,
): void {
  if (!isPostgresSqlConnection(database)) {
    const hasCohorts = tableExists(database, CONTINUATION_FOLD_COHORTS_TABLE);
    const hasMembers = tableExists(database, CONTINUATION_FOLD_COHORT_MEMBERS_TABLE);
    if (hasCohorts !== hasMembers) {
      throw new Error(
        `Unsupported continuation fold-cohort schema: partial side table (${CONTINUATION_FOLD_COHORTS_TABLE}=${hasCohorts}, ${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}=${hasMembers})`,
      );
    }
    if (hasCohorts && hasMembers) {
      const facts = getAdmittedSqliteSchemaFacts(database);
      if (facts && !facts.indexes.has(CONTINUATION_FOLD_MEMBERS_INDEX)) {
        throw new Error(
          `Unsupported continuation fold-cohort schema: missing index ${CONTINUATION_FOLD_MEMBERS_INDEX}`,
        );
      }
    }
  }
  if (
    !isPostgresSqlConnection(database) &&
    tableExists(database, CONTINUATION_FOLD_COHORT_TARGETS_TABLE) &&
    !tableHasColumn(database, CONTINUATION_FOLD_COHORT_TARGETS_TABLE, "target_agent_id")
  ) {
    throw new Error(
      `Unsupported ${CONTINUATION_FOLD_COHORT_TARGETS_TABLE} schema: missing required column target_agent_id. Store preserved untouched for diagnosis.`,
    );
  }
  installContinuationCustodySchema(database, runWrite);
}

function withFoldCohorts(db: EngineConnection, record: ContinuationRecord): ContinuationRecord {
  const foldCohorts = readBoundUnpaidCohorts(db, record);
  return foldCohorts !== undefined ? { ...record, foldCohorts } : record;
}

/**
 * FIFO list in `(created_at, record_id)` order. The first-use table may be
 * absent on reads; presence comes from the handle's admitted schema facts.
 */
export function listContinuationRecordsInDatabase(
  db: EngineConnection,
  query: ContinuationRecordQuery,
): ContinuationRecord[] {
  return tableExists(db, CONTINUATION_RECORDS_TABLE)
    ? selectRecords(db, query).map((record) => withFoldCohorts(db, record))
    : [];
}

/**
 * Whether session maintenance must read continuation rows or custody through the state worker.
 * Any pending session delivery qualifies; only the worker's decoder tells which rows are
 * continuation-owned, and the custody projection names live owners.
 */
export function readContinuationMaintenanceStateInDatabase(db: EngineConnection) {
  const pending = deliveryQueueEntriesQuery({ db }, [SESSION_DELIVERY_QUEUE_NAME], "pending");
  return {
    pendingSessionDeliveries: executeSqliteQuerySync(db, pending.limit(1)).rows.length > 0,
    liveCustody: listContinuationRecordsInDatabase(db, { statuses: LIVE_STATUSES }).length > 0,
  };
}

/** Durable create keyed by owner and kind; an existing record ID is never overwritten. */
export function createContinuationRecordInDatabase(
  db: EngineConnection,
  input: NewContinuationRecord,
): ContinuationCreateResult {
  const invalid = validateNewRecord(input);
  if (invalid) {
    throw new Error(`invalid continuation record ${input.recordId}: ${invalid}`);
  }
  const existing = readRecord(db, input.recordId);
  if (existing) {
    return {
      outcome: "exists",
      recordId: input.recordId,
      ...(existing.attachmentId !== undefined ? { attachmentId: existing.attachmentId } : {}),
    };
  }
  const record = newRecord(input);
  insertRecord(db, record);
  return { outcome: "created", record, ...commitFacts(db, [record.ownerSessionKey], []) };
}

/**
 * Revision CAS over one or more records, all or nothing. With several updates
 * this is the rollback write: no owner condition, only exact revisions.
 */
export function updateContinuationRecordsInDatabase(
  db: EngineConnection,
  updates: readonly ContinuationRecordUpdate[],
  now: number,
): ContinuationUpdateResult {
  const planned: Planned[] = [];
  const seen = new Set<string>();
  for (const update of updates) {
    if (seen.has(update.recordId)) {
      return {
        outcome: "invalid_transition",
        recordId: update.recordId,
        reason: "a record may appear once per write",
      };
    }
    seen.add(update.recordId);
    const current = readRecord(db, update.recordId);
    const failure = casCheck(current, update.recordId, update.expectedRevision);
    if (failure || !current) {
      return failure ?? { outcome: "not_found", recordId: update.recordId };
    }
    if (current.ownerSessionKey !== update.ownerSessionKey) {
      return {
        outcome: "invalid_transition",
        recordId: update.recordId,
        reason: "record belongs to another owner",
      };
    }
    const plan = planPatch(current, update.patch, now);
    if ("invalid" in plan) {
      return { outcome: "invalid_transition", recordId: update.recordId, reason: plan.invalid };
    }
    planned.push(plan);
  }
  const facts = writePlanned(db, planned);
  return { outcome: "applied", records: planned.map(({ next }) => next), ...facts };
}

/**
 * Owner-conditioned election replacement (RFC §5.4.3), as at C: reread the
 * owner's live work records, require the caller's snapshot exactly, CAS every
 * superseded parked record, require the new record to be new, then write all
 * of it. Chain identity is not part of the condition (Q5).
 */
export function electContinuationWorkInDatabase(
  db: EngineConnection,
  election: ContinuationElection,
): ContinuationElectionResult {
  const { create, ownerSessionKey } = election;
  if (create.kind !== "work" || create.ownerSessionKey !== ownerSessionKey) {
    throw new Error("continuation election must create a work record for its owner");
  }
  const invalid = validateNewRecord(create);
  if (invalid) {
    throw new Error(`invalid continuation record ${create.recordId}: ${invalid}`);
  }
  const live = new Map(
    selectRecords(db, {
      ownerSessionKey,
      kinds: ["work"],
      statuses: LIVE_STATUSES,
    })
      .filter((record) => record.cancelRequestedAt === undefined)
      .map((record) => [record.recordId, record]),
  );
  const expected = new Map(election.expectedLive.map((entry) => [entry.recordId, entry]));
  if (
    expected.size !== election.expectedLive.length ||
    expected.size !== live.size ||
    [...expected.values()].some((entry) => {
      const current = live.get(entry.recordId);
      return current?.revision !== entry.revision || current.status !== entry.status;
    })
  ) {
    return { outcome: "owner_changed", ownerSessionKey };
  }
  const planned: Planned[] = [];
  for (const prior of election.supersede) {
    const current = live.get(prior.recordId);
    if (
      !current ||
      current.status !== "queued" ||
      planned.some(({ next }) => next.recordId === prior.recordId)
    ) {
      return { outcome: "invalid_prior", recordId: prior.recordId };
    }
    const failure = casCheck(current, prior.recordId, prior.expectedRevision);
    if (failure) {
      return failure;
    }
    const plan = planPatch(
      current,
      {
        status: "succeeded",
        phase: prior.phase,
        failureReason: null,
        stateJson: prior.stateJson,
        updatedAt: election.now,
      },
      election.now,
    );
    if ("invalid" in plan) {
      return { outcome: "invalid_prior", recordId: prior.recordId };
    }
    planned.push(plan);
  }
  if (readRecord(db, create.recordId)) {
    return { outcome: "exists", recordId: create.recordId };
  }
  // Supersede first, then insert: a fault between them must roll both back.
  for (const { next, expectedRevision } of planned) {
    writeRecord(db, next, expectedRevision);
  }
  const created = newRecord(create);
  insertRecord(db, created);
  return {
    outcome: "elected",
    created,
    superseded: planned.map(({ next }) => next),
    ...commitFacts(
      db,
      [ownerSessionKey],
      [],
      planned.flatMap(({ ended }) => (ended ? [ended] : [])),
    ),
  };
}

/**
 * Claim a queued delegate for a spawn attempt. The attempt ID is the next
 * integer after every recorded attempt, so IDs are strictly increasing and
 * never reused, and the child run ID comes only from the shared run-key formatter.
 */
export function claimContinuationSpawnAttemptInDatabase(
  db: EngineConnection,
  input: { recordId: string; expectedRevision: number; now: number; stateJson?: string },
): ContinuationClaimResult {
  const current = readRecord(db, input.recordId);
  const failure = casCheck(current, input.recordId, input.expectedRevision);
  if (failure || !current) {
    return failure ?? { outcome: "not_found", recordId: input.recordId };
  }
  const refuse = (reason: string): ContinuationClaimResult => ({
    outcome: "not_claimable",
    recordId: input.recordId,
    reason,
  });
  if (current.kind !== "delegate") {
    return refuse("only delegate records carry spawn attempts");
  }
  if (current.status !== "queued") {
    return refuse(`status is ${current.status}`);
  }
  if (current.cancelRequestedAt !== undefined) {
    return refuse("cancel requested");
  }
  if (current.handoff) {
    return refuse("already handed off");
  }
  const attemptId =
    current.spawnAttempts.reduce((highest, attempt) => Math.max(highest, attempt.attemptId), 0) + 1;
  const childRunId = formatContinuationChildRunId(current.recordId, attemptId);
  if (current.spawnAttempts.some((attempt) => attempt.childRunId === childRunId)) {
    return refuse("child run id already recorded");
  }
  const attempt: ContinuationSpawnAttempt = { attemptId, childRunId, claimedAt: input.now };
  const plan = planPatch(
    current,
    {
      status: "running",
      ...(input.stateJson !== undefined ? { stateJson: input.stateJson } : {}),
    },
    input.now,
  );
  if ("invalid" in plan) {
    return refuse(plan.invalid);
  }
  const record = { ...plan.next, spawnAttempts: [...current.spawnAttempts, attempt] };
  const facts = writePlanned(db, [{ ...plan, next: record }]);
  return { outcome: "claimed", record: withFoldCohorts(db, record), attempt, ...facts };
}

/** Record the phase in which the latest spawn attempt failed, with an optional CAS patch. */
export function recordContinuationSpawnAttemptFailureInDatabase(
  db: EngineConnection,
  input: ContinuationAttemptFailureInput,
  now: number,
): ContinuationUpdateResult {
  const current = readRecord(db, input.recordId);
  const failure = casCheck(current, input.recordId, input.expectedRevision);
  if (failure || !current) {
    return failure ?? { outcome: "not_found", recordId: input.recordId };
  }
  const latest = current.spawnAttempts.at(-1);
  const invalid = (reason: string): ContinuationUpdateResult => ({
    outcome: "invalid_transition",
    recordId: input.recordId,
    reason,
  });
  if (!CONTINUATION_SPAWN_FAILURE_PHASES.has(input.failurePhase)) {
    return invalid("unknown spawn failure phase");
  }
  if (current.status !== "running" || latest?.attemptId !== input.attemptId) {
    return invalid("only the running record's latest attempt can fail");
  }
  if (latest.failurePhase !== undefined) {
    return invalid("attempt failure already recorded");
  }
  const plan = planPatch(current, input.patch ?? {}, now);
  if ("invalid" in plan) {
    return invalid(plan.invalid);
  }
  const record = {
    ...plan.next,
    spawnAttempts: [
      ...current.spawnAttempts.slice(0, -1),
      { ...latest, failurePhase: input.failurePhase },
    ],
  };
  const facts = writePlanned(db, [{ ...plan, next: record }]);
  return { outcome: "applied", records: [record], ...facts };
}

/**
 * Remove one record at an exact revision (an unaccepted delegate, RFC §5.4.8
 * item 4). A handed-off record was accepted; deleting it would free its ID
 * for a create that reopens the custody the handoff moved away.
 */
export function deleteContinuationRecordInDatabase(
  db: EngineConnection,
  input: { recordId: string; expectedRevision: number },
): ContinuationDeleteResult {
  const current = readRecord(db, input.recordId);
  const failure = casCheck(current, input.recordId, input.expectedRevision);
  if (failure || !current) {
    return failure ?? { outcome: "not_found", recordId: input.recordId };
  }
  if (current.handoff) {
    return {
      outcome: "invalid_transition",
      recordId: input.recordId,
      reason: "a handed-off record cannot be deleted",
    };
  }
  executeSqliteQuerySync(
    db,
    custodyDb(db)
      .deleteFrom(CONTINUATION_RECORDS_TABLE)
      .where("record_id", "=", input.recordId)
      .where("revision", "=", input.expectedRevision),
  );
  return {
    outcome: "deleted",
    recordId: input.recordId,
    ...commitFacts(
      db,
      [current.ownerSessionKey],
      current.attachmentId
        ? planReleasedAttachment(db, {
            recordId: current.recordId,
            ownerSessionKey: current.ownerSessionKey,
            attachmentId: current.attachmentId,
          })
        : [],
    ),
  };
}

/** Retention: terminal records end after the cutoff unless a notice obligation is pending. */
export function pruneContinuationRecordsInDatabase(
  db: EngineConnection,
  input: { endedBefore: number },
): ContinuationPruneResult {
  if (!tableExists(db, CONTINUATION_RECORDS_TABLE)) {
    return { deletedRecordIds: [] };
  }
  const toDelete = executeSqliteQuerySync(
    db,
    custodyDb(db)
      .selectFrom(CONTINUATION_RECORDS_TABLE)
      .select(["record_id", "owner_session_key", "ended_at", "state_json"])
      .where("status", "in", ["succeeded", "failed", "cancelled"])
      .where("phase", "!=", "bracket-election-quarantined")
      .where("ended_at", "<", input.endedBefore)
      .where("terminal_notice_pending", "is", null),
  ).rows;
  // Backfill prune-surviving continuationBracketResolvedAt on subagent_runs ONLY from
  // retained authoritative bracket custody rows in the same state.db transaction before delete.
  if (toDelete.length > 0 && tableExists(db, "subagent_runs")) {
    for (const row of toDelete) {
      let originRunId: string | undefined;
      try {
        const state: unknown = JSON.parse(row.state_json);
        originRunId =
          isRecord(state) && typeof state.originRunId === "string" && state.originRunId.trim()
            ? state.originRunId.trim()
            : undefined;
      } catch {
        originRunId = undefined;
      }
      if (
        !originRunId ||
        row.record_id !== continuationBracketDelegateRecordId(row.owner_session_key, originRunId)
      ) {
        continue;
      }
      const subagentRow: unknown = db
        .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
        .get(originRunId);
      if (!isRecord(subagentRow) || typeof subagentRow.payload_json !== "string") {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(subagentRow.payload_json);
        if (!isRecord(parsed)) {
          continue;
        }
        const resolvedAt = typeof row.ended_at === "number" ? row.ended_at : Date.now();
        const target =
          isRecord(parsed.parentCompletion) && parsed.parentCompletion.completionTarget === "parent"
            ? parsed.parentCompletion
            : parsed;
        if (typeof target.continuationBracketResolvedAt !== "number") {
          target.continuationBracketResolvedAt = resolvedAt;
          db.prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?").run(
            JSON.stringify(parsed),
            originRunId,
          );
        }
      } catch {
        // Leave malformed payload untouched.
      }
    }
  }
  const deleted = executeSqliteQuerySync(
    db,
    custodyDb(db)
      .deleteFrom(CONTINUATION_RECORDS_TABLE)
      .where("status", "in", ["succeeded", "failed", "cancelled"])
      .where("ended_at", "<", input.endedBefore)
      .where("terminal_notice_pending", "is", null)
      .returning("record_id"),
  ).rows;
  return {
    deletedRecordIds: deleted
      .map((row) => row.record_id)
      .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

/** Commands that read or delete only, so they never create the first-use table. */
const SCHEMALESS_COMMANDS: ReadonlySet<keyof ContinuationCustodyWorkerOperations> = new Set<
  keyof ContinuationCustodyWorkerOperations
>([
  "continuationCustody.list",
  "continuationCustody.prune",
  "continuationCustody.readBootFacts",
  "continuationCustody.listFoldCohorts",
  "continuationCustody.pruneOrphanFoldCohorts",
]);

type ContinuationCustodyOperationHandlers = {
  [Type in keyof ContinuationCustodyWorkerOperations]: (
    input: ContinuationCustodyWorkerOperations[Type]["input"],
    context: WorkerOperationContext,
  ) => ContinuationCustodyWorkerOperations[Type]["output"];
};

/** One custody command is one state write transaction in the shared state worker. */
function runCustodyCommand<Result>(
  type: keyof ContinuationCustodyWorkerOperations,
  { open, stateOptions }: WorkerOperationContext,
  apply: (database: OpenClawStateDatabase) => Result,
): Result {
  return runOpenClawStateWriteTransaction(
    (database) => {
      if (!SCHEMALESS_COMMANDS.has(type)) {
        ensureContinuationCustodySchema(database.db);
      }
      requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
      const result = apply(database);
      requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
      return result;
    },
    { database: open(), ...stateOptions() },
  );
}

/** The shared-state worker's `continuationCustody` domain (openclaw-state-worker-registry.ts). */
export const continuationCustodyOperations: ContinuationCustodyOperationHandlers = {
  "continuationCustody.create": (input, context) =>
    runCustodyCommand("continuationCustody.create", context, ({ db }) =>
      createContinuationRecordInDatabase(db, input.record),
    ),
  "continuationCustody.update": (input, context) =>
    runCustodyCommand("continuationCustody.update", context, ({ db }) =>
      updateContinuationRecordsInDatabase(db, input.updates, input.now),
    ),
  "continuationCustody.elect": (input, context) =>
    runCustodyCommand("continuationCustody.elect", context, ({ db }) =>
      electContinuationWorkInDatabase(db, input),
    ),
  "continuationCustody.claimSpawnAttempt": (input, context) =>
    runCustodyCommand("continuationCustody.claimSpawnAttempt", context, ({ db }) =>
      claimContinuationSpawnAttemptInDatabase(db, input),
    ),
  "continuationCustody.recordSpawnAttemptFailure": (input, context) =>
    runCustodyCommand("continuationCustody.recordSpawnAttemptFailure", context, ({ db }) =>
      recordContinuationSpawnAttemptFailureInDatabase(db, input, input.now),
    ),
  "continuationCustody.delete": (input, context) =>
    runCustodyCommand("continuationCustody.delete", context, ({ db }) =>
      deleteContinuationRecordInDatabase(db, input),
    ),
  "continuationCustody.prune": (input, context) =>
    runCustodyCommand("continuationCustody.prune", context, ({ db }) =>
      pruneContinuationRecordsInDatabase(db, input),
    ),
  "continuationCustody.settleNotice": (input, context) =>
    runCustodyCommand("continuationCustody.settleNotice", context, (database) =>
      settleContinuationNoticeInDatabase(database, input),
    ),
  "continuationCustody.quarantine": (input, context) =>
    runCustodyCommand("continuationCustody.quarantine", context, (database) =>
      quarantineContinuationRecordInDatabase(database, input),
    ),
  "continuationCustody.reconcileQuarantine": (input, context) =>
    runCustodyCommand("continuationCustody.reconcileQuarantine", context, (database) =>
      reconcileContinuationQuarantineInDatabase(database, input),
    ),
  "continuationCustody.releasePostCompaction": (input, context) =>
    runCustodyCommand("continuationCustody.releasePostCompaction", context, (database) =>
      releaseContinuationPostCompactionInDatabase(database, input),
    ),
  "continuationCustody.annotateFold": (input, context) =>
    runCustodyCommand("continuationCustody.annotateFold", context, ({ db }) =>
      annotateFoldCohortInDatabase(db, input),
    ),
  "continuationCustody.claimFoldPayment": (input, context) =>
    runCustodyCommand("continuationCustody.claimFoldPayment", context, ({ db }) =>
      claimFoldPaymentInDatabase(db, input),
    ),
  "continuationCustody.settleFoldPayment": (input, context) =>
    runCustodyCommand("continuationCustody.settleFoldPayment", context, ({ db }) =>
      settleFoldPaymentInDatabase(db, input),
    ),
  "continuationCustody.releaseFoldPayment": (input, context) =>
    runCustodyCommand("continuationCustody.releaseFoldPayment", context, ({ db }) =>
      releaseFoldPaymentInDatabase(db, input),
    ),
  "continuationCustody.listFoldCohorts": (input, context) =>
    runCustodyCommand("continuationCustody.listFoldCohorts", context, ({ db }) =>
      listFoldCohortsInDatabase(db, input),
    ),
  "continuationCustody.pruneOrphanFoldCohorts": (input, context) =>
    runCustodyCommand("continuationCustody.pruneOrphanFoldCohorts", context, ({ db }) =>
      pruneOrphanFoldCohortsInDatabase(db, input),
    ),
  // Recovery and projection hydration read inside the write FIFO so they
  // observe every earlier committed custody write.
  "continuationCustody.list": (input, context) =>
    runCustodyCommand("continuationCustody.list", context, ({ db }) =>
      listContinuationRecordsInDatabase(db, input),
    ),
  "continuationCustody.readBootFacts": (_input, context) =>
    runCustodyCommand("continuationCustody.readBootFacts", context, ({ db }) => ({
      live: listContinuationRecordsInDatabase(db, { statuses: ["queued", "running"] }),
    })),
};
