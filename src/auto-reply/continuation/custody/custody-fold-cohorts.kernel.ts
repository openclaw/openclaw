// Fold cohorts of the continuation custody store: chain-cost deficits that a
// completion could not write to its child session, bound to the delegate rows
// that carry them. A membership is valid only while its record revision is the
// row's revision; `chainTokensFold` in the row's state stays the scalar copy
// older builds read. Every function runs inside one custody write transaction.
import crypto from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../../infra/kysely-sync.js";
import type { EngineConnection } from "../../../infra/sql-connection.js";
import { tableExists } from "../../../state/openclaw-state-db-schema-helpers.js";
import {
  commitFacts,
  CONTINUATION_FOLD_COHORT_MEMBERS_TABLE,
  CONTINUATION_FOLD_COHORT_TARGETS_TABLE,
  CONTINUATION_FOLD_COHORTS_TABLE,
  CONTINUATION_RECORDS_TABLE,
  custodyDb,
  LIVE_STATUSES,
  planPatch,
  readRecord,
  writeRecord,
} from "./custody-store.kernel.js";
import type {
  ContinuationFoldAnnotationInput,
  ContinuationFoldAnnotationResult,
  ContinuationFoldCohort,
  ContinuationFoldCohortState,
  ContinuationFoldPaymentClaim,
  ContinuationFoldPaymentClaimInput,
  ContinuationFoldPaymentSettlement,
  ContinuationRecord,
} from "./custody-store.types.js";

const FOLD_KEY = "chainTokensFold";
const CHILD_EVENT_PREFIX = "continuation-fold-";
const REQUESTER_EVENT_PREFIX = "continuation-fold-req-";
const UNIDENTIFIED_PREFIX = "continuation-fold-unidentified-";

function pairedChildCohortId(cohortId: string): string | undefined {
  return cohortId.startsWith(REQUESTER_EVENT_PREFIX)
    ? `${CHILD_EVENT_PREFIX}${cohortId.slice(REQUESTER_EVENT_PREFIX.length)}`
    : undefined;
}

function pairedRequesterCohortId(cohortId: string): string | undefined {
  return cohortId.startsWith(CHILD_EVENT_PREFIX) &&
    !cohortId.startsWith(REQUESTER_EVENT_PREFIX) &&
    !cohortId.startsWith(UNIDENTIFIED_PREFIX)
    ? `${REQUESTER_EVENT_PREFIX}${cohortId.slice(CHILD_EVENT_PREFIX.length)}`
    : undefined;
}

/** The singleton cohort of a fold no membership explains, per row revision. */
function unidentifiedFoldCohortId(recordId: string, revision: number): string {
  const digest = crypto
    .createHash("sha256")
    .update(`${recordId}\0${revision}`)
    .digest("hex")
    .slice(0, 32);
  return `continuation-fold-unidentified-${digest}`;
}

function parseState(stateJson: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(stateJson);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function readRecordFold(stateJson: string): number {
  const fold = parseState(stateJson)?.[FOLD_KEY];
  return typeof fold === "number" && Number.isSafeInteger(fold) && fold > 0 ? fold : 0;
}

function stateJsonWithFold(stateJson: string, fold: number): string | undefined {
  const state = parseState(stateJson);
  if (!state) {
    return undefined;
  }
  if (fold > 0) {
    state[FOLD_KEY] = fold;
  } else {
    delete state[FOLD_KEY];
  }
  return JSON.stringify(state);
}

type CohortRow = {
  cohort_id: string;
  owner_session_key: string;
  amount: number;
  origin: string;
  state: string;
  payer: string | null;
  target_session_id: string | null;
  target_chain_id: string | null;
  /** Present only on prior-format R10 stores where revision was stored inline on this table. */
  target_lifecycle_revision?: string | null;
  created_at: number;
  updated_at: number;
};

type CohortTargetRow = {
  cohort_id: string;
  target_lifecycle_revision: string | null;
  target_agent_id?: string | null;
  amount_unknown: number;
};

function decodeCohortRow(row: CohortRow, target?: CohortTargetRow): ContinuationFoldCohort {
  const inlineLifecycleRevision =
    typeof row.target_lifecycle_revision === "string" ? row.target_lifecycle_revision : undefined;
  const resolvedLifecycleRevision = target?.target_lifecycle_revision ?? inlineLifecycleRevision;
  const resolvedAgentId =
    typeof target?.target_agent_id === "string" && target.target_agent_id.length > 0
      ? target.target_agent_id
      : undefined;
  return {
    cohortId: row.cohort_id,
    ownerSessionKey: row.owner_session_key,
    amount: row.amount,
    ...(target?.amount_unknown === 1 ? { amountUnknown: true } : {}),
    // SAFETY: the table's CHECK constraints admit only these values.
    origin: row.origin as ContinuationFoldCohort["origin"],
    // SAFETY: the table's CHECK constraints admit only these values.
    state: row.state as ContinuationFoldCohortState,
    ...(row.payer !== null ? { payer: row.payer } : {}),
    ...(row.target_session_id !== null ? { targetSessionId: row.target_session_id } : {}),
    ...(row.target_chain_id !== null ? { targetChainId: row.target_chain_id } : {}),
    ...(resolvedLifecycleRevision !== undefined
      ? { targetLifecycleRevision: resolvedLifecycleRevision }
      : {}),
    ...(resolvedAgentId !== undefined ? { targetAgentId: resolvedAgentId } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function readCohortTarget(db: EngineConnection, cohortId: string): CohortTargetRow | undefined {
  if (!tableExists(db, CONTINUATION_FOLD_COHORT_TARGETS_TABLE)) {
    return undefined;
  }
  return executeSqliteQueryTakeFirstSync(
    db,
    custodyDb(db)
      .selectFrom(CONTINUATION_FOLD_COHORT_TARGETS_TABLE)
      .selectAll()
      .where("cohort_id", "=", cohortId),
  );
}

function readCohortTargetsById(db: EngineConnection): Map<string, CohortTargetRow> {
  if (!tableExists(db, CONTINUATION_FOLD_COHORT_TARGETS_TABLE)) {
    return new Map();
  }
  const rows = executeSqliteQuerySync(
    db,
    custodyDb(db).selectFrom(CONTINUATION_FOLD_COHORT_TARGETS_TABLE).selectAll(),
  ).rows;
  return new Map(rows.map((row) => [row.cohort_id, row]));
}

function upsertCohortTarget(
  db: EngineConnection,
  cohortId: string,
  targetLifecycleRevision: string | undefined,
  amountUnknown?: boolean,
  targetAgentId?: string,
): void {
  if (
    !tableExists(db, CONTINUATION_FOLD_COHORT_TARGETS_TABLE) ||
    (targetLifecycleRevision === undefined && !amountUnknown && targetAgentId === undefined)
  ) {
    return;
  }
  executeSqliteQuerySync(
    db,
    custodyDb(db)
      .insertInto(CONTINUATION_FOLD_COHORT_TARGETS_TABLE)
      .values({
        cohort_id: cohortId,
        target_lifecycle_revision: targetLifecycleRevision ?? null,
        target_agent_id: targetAgentId ?? null,
        amount_unknown: amountUnknown ? 1 : 0,
      })
      .onConflict((conflict) =>
        conflict.column("cohort_id").doUpdateSet({
          target_lifecycle_revision: targetLifecycleRevision ?? null,
          target_agent_id: targetAgentId ?? null,
          amount_unknown: amountUnknown ? 1 : 0,
        }),
      ),
  );
}

function readCohort(db: EngineConnection, cohortId: string): ContinuationFoldCohort | undefined {
  const row = executeSqliteQueryTakeFirstSync(
    db,
    custodyDb(db)
      .selectFrom(CONTINUATION_FOLD_COHORTS_TABLE)
      .selectAll()
      .where("cohort_id", "=", cohortId),
  );
  return row ? decodeCohortRow(row, readCohortTarget(db, cohortId)) : undefined;
}

function insertCohort(
  db: EngineConnection,
  cohort: Pick<
    ContinuationFoldCohort,
    | "cohortId"
    | "ownerSessionKey"
    | "amount"
    | "amountUnknown"
    | "origin"
    | "targetSessionId"
    | "targetChainId"
    | "targetLifecycleRevision"
    | "targetAgentId"
  > & { initialState?: "unpaid" | "held"; initialPayer?: string },
  now: number,
): void {
  if (readCohort(db, cohort.cohortId)) {
    // Never overwrite existing target evidence (e.g. on a retained held requester cohort) during replay.
    return;
  }
  const initialState = cohort.initialState ?? "unpaid";
  executeSqliteQuerySync(
    db,
    custodyDb(db)
      .insertInto(CONTINUATION_FOLD_COHORTS_TABLE)
      .values({
        cohort_id: cohort.cohortId,
        owner_session_key: cohort.ownerSessionKey,
        amount: cohort.amount,
        origin: cohort.origin,
        state: initialState,
        payer: initialState === "held" ? (cohort.initialPayer ?? "witness-lookup-failed") : null,
        target_session_id: cohort.targetSessionId ?? null,
        target_chain_id: cohort.targetChainId ?? null,
        created_at: now,
        updated_at: now,
      })
      .onConflict((conflict) => conflict.column("cohort_id").doNothing()),
  );
  upsertCohortTarget(
    db,
    cohort.cohortId,
    cohort.targetLifecycleRevision,
    cohort.amountUnknown,
    cohort.targetAgentId,
  );
}

function bindMember(db: EngineConnection, record: ContinuationRecord, cohortId: string): void {
  executeSqliteQuerySync(
    db,
    custodyDb(db)
      .insertInto(CONTINUATION_FOLD_COHORT_MEMBERS_TABLE)
      .values({ record_id: record.recordId, cohort_id: cohortId, record_revision: record.revision })
      .onConflict((conflict) => conflict.columns(["record_id", "cohort_id"]).doNothing()),
  );
}

/** Cohorts whose membership is bound to the row's current revision. */
function boundCohorts(db: EngineConnection, record: ContinuationRecord): ContinuationFoldCohort[] {
  const targetsById = readCohortTargetsById(db);
  return executeSqliteQuerySync(
    db,
    custodyDb(db)
      .selectFrom(CONTINUATION_FOLD_COHORT_MEMBERS_TABLE)
      .innerJoin(
        CONTINUATION_FOLD_COHORTS_TABLE,
        `${CONTINUATION_FOLD_COHORTS_TABLE}.cohort_id`,
        `${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.cohort_id`,
      )
      .selectAll(CONTINUATION_FOLD_COHORTS_TABLE)
      .where(`${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.record_id`, "=", record.recordId)
      .where(`${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.record_revision`, "=", record.revision)
      .orderBy(`${CONTINUATION_FOLD_COHORTS_TABLE}.cohort_id`),
  ).rows.map((row) => decodeCohortRow(row, targetsById.get(row.cohort_id)));
}

/**
 * Bound not-yet-paid cohorts on a delegate row at its current revision (runtime metadata only).
 * Returns `[]` when the row has bound memberships that are all `paid`, and `undefined` only when
 * no bound membership exists (so a paid running row is never mistaken for a legacy scalar fold).
 */
export function readBoundUnpaidCohorts(
  db: EngineConnection,
  record: ContinuationRecord,
): readonly { cohortId: string; amount: number }[] | undefined {
  if (
    record.kind !== "delegate" ||
    !tableExists(db, CONTINUATION_FOLD_COHORTS_TABLE) ||
    !tableExists(db, CONTINUATION_FOLD_COHORT_MEMBERS_TABLE)
  ) {
    return undefined;
  }
  const bound = boundCohorts(db, record);
  if (bound.length === 0) {
    return undefined;
  }
  return bound
    .filter((cohort) => cohort.state !== "paid")
    .map((cohort) => ({ cohortId: cohort.cohortId, amount: cohort.amount }));
}

function readRecordFoldOrigin(stateJson: string):
  | {
      sessionId: string;
      lifecycleRevision: string;
      chainId: string;
    }
  | undefined {
  const state = parseState(stateJson);
  const raw = state?.chainTokensFoldOrigin;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const sessionId = "sessionId" in raw ? raw.sessionId : undefined;
  const lifecycleRevision = "lifecycleRevision" in raw ? raw.lifecycleRevision : undefined;
  const chainId = "chainId" in raw ? raw.chainId : undefined;
  if (
    typeof sessionId === "string" &&
    sessionId.length > 0 &&
    typeof lifecycleRevision === "string" &&
    lifecycleRevision.length > 0 &&
    typeof chainId === "string" &&
    chainId.length > 0
  ) {
    return { sessionId, lifecycleRevision, chainId };
  }
  return undefined;
}

/**
 * A fold with no bound cohort was written by an older build, or before cohorts
 * existed. It becomes its own cohort for this row revision, never a copy of a
 * cohort a stale membership once named. Legacy scalars without a durable
 * chainTokensFoldOrigin are always adopted as HELD (requester-incarnation-unproven)
 * with no target fields so they are never bound to a later occupant.
 */
function adoptUnidentifiedFold(db: EngineConnection, record: ContinuationRecord, now: number) {
  const fold = readRecordFold(record.stateJson);
  if (fold === 0 || boundCohorts(db, record).length > 0) {
    return;
  }
  const cohortId = unidentifiedFoldCohortId(record.recordId, record.revision);
  const origin = readRecordFoldOrigin(record.stateJson);
  insertCohort(
    db,
    origin
      ? {
          cohortId,
          ownerSessionKey: record.ownerSessionKey,
          amount: fold,
          origin: "unidentified",
          targetSessionId: origin.sessionId,
          targetLifecycleRevision: origin.lifecycleRevision,
          targetChainId: origin.chainId,
        }
      : {
          cohortId,
          ownerSessionKey: record.ownerSessionKey,
          amount: fold,
          origin: "unidentified",
          initialState: "held",
          initialPayer: "requester-incarnation-unproven",
        },
    now,
  );
  bindMember(db, record, cohortId);
}

/** Rewrite the row's scalar fold to its bound unpaid cohorts; the revision moves with it. */
function writeFoldProjection(db: EngineConnection, record: ContinuationRecord, now: number) {
  const fold = boundCohorts(db, record)
    .filter((cohort) => cohort.state !== "paid")
    .reduce((sum, cohort) => sum + cohort.amount, 0);
  if (fold === readRecordFold(record.stateJson)) {
    return;
  }
  const stateJson = stateJsonWithFold(record.stateJson, fold);
  if (stateJson === undefined) {
    throw new Error(`continuation record ${record.recordId} has no state object for its fold`);
  }
  const plan = planPatch(record, { stateJson }, now);
  if ("invalid" in plan) {
    throw new Error(`continuation record ${record.recordId} fold rewrite: ${plan.invalid}`);
  }
  writeRecord(db, plan.next, plan.expectedRevision);
}

/**
 * Mint a cohort for one accounting event and bind it to each still-queued row
 * the caller saw. An existing cohort ID is the same event replayed: nothing is
 * minted again. A row keeps every cohort it already carried.
 */
export function annotateFoldCohortInDatabase(
  db: EngineConnection,
  input: ContinuationFoldAnnotationInput,
): ContinuationFoldAnnotationResult {
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0) {
    throw new Error(`invalid continuation fold amount ${input.amount}`);
  }
  const existing = readCohort(db, input.cohortId);
  if (existing) {
    // Atomically transition an existing `unpaid` cohort to `held` when requested (e.g. lookup
    // failure hold), so reopening after a crash NEVER leaves an existing `unpaid` row rechargeable.
    if (input.initialState === "held" && existing.state === "unpaid") {
      const holdPayer = input.initialPayer ?? "witness-lookup-failed";
      executeSqliteQuerySync(
        db,
        custodyDb(db)
          .updateTable(CONTINUATION_FOLD_COHORTS_TABLE)
          .set({ state: "held", payer: holdPayer, updated_at: input.now })
          .where("cohort_id", "=", input.cohortId)
          .where("state", "=", "unpaid"),
      );
      // Paired hold: also transition any unpaid paired requester cohort to `held` in the same commit
      // so recovery can never pay the requester without a matching child charge/receipt.
      const reqId = pairedRequesterCohortId(input.cohortId);
      if (reqId) {
        executeSqliteQuerySync(
          db,
          custodyDb(db)
            .updateTable(CONTINUATION_FOLD_COHORTS_TABLE)
            .set({ state: "held", payer: holdPayer, updated_at: input.now })
            .where("cohort_id", "=", reqId)
            .where("state", "=", "unpaid"),
        );
      }
      return {
        outcome: "exists",
        cohortId: input.cohortId,
        existingState: "held",
        existingCohort: { ...existing, state: "held", payer: holdPayer, updatedAt: input.now },
      };
    }
    // Allow binding queued carrier rows onto an already-recorded `unpaid` intent (e.g. when
    // direct accounting recorded its durable intent before a transient agent-DB write failure).
    if (
      existing.state !== "unpaid" ||
      input.records.length === 0 ||
      input.initialState === "held"
    ) {
      return {
        outcome: "exists",
        cohortId: input.cohortId,
        existingState: existing.state,
        existingCohort: existing,
      };
    }
  } else {
    insertCohort(
      db,
      {
        cohortId: input.cohortId,
        ownerSessionKey: input.ownerSessionKey,
        amount: input.amount,
        ...(input.amountUnknown ? { amountUnknown: true } : {}),
        origin: "event",
        ...(input.targetSessionId !== undefined ? { targetSessionId: input.targetSessionId } : {}),
        ...(input.targetChainId !== undefined ? { targetChainId: input.targetChainId } : {}),
        ...(input.targetLifecycleRevision !== undefined
          ? { targetLifecycleRevision: input.targetLifecycleRevision }
          : {}),
        ...(input.targetAgentId !== undefined ? { targetAgentId: input.targetAgentId } : {}),
        ...(input.initialState !== undefined ? { initialState: input.initialState } : {}),
        ...(input.initialPayer !== undefined ? { initialPayer: input.initialPayer } : {}),
      },
      input.now,
    );
    if (input.requesterCohort) {
      insertCohort(
        db,
        {
          cohortId: input.requesterCohort.cohortId,
          ownerSessionKey: input.requesterCohort.ownerSessionKey,
          amount: input.amount,
          ...(input.amountUnknown ? { amountUnknown: true } : {}),
          origin: "event",
          ...(input.requesterCohort.targetSessionId !== undefined
            ? { targetSessionId: input.requesterCohort.targetSessionId }
            : {}),
          ...(input.requesterCohort.targetChainId !== undefined
            ? { targetChainId: input.requesterCohort.targetChainId }
            : {}),
          ...(input.requesterCohort.targetLifecycleRevision !== undefined
            ? { targetLifecycleRevision: input.requesterCohort.targetLifecycleRevision }
            : {}),
          ...(input.requesterCohort.targetAgentId !== undefined
            ? { targetAgentId: input.requesterCohort.targetAgentId }
            : {}),
          ...((input.requesterCohort.initialState ?? input.initialState) !== undefined
            ? { initialState: input.requesterCohort.initialState ?? input.initialState }
            : {}),
          ...((input.requesterCohort.initialPayer ?? input.initialPayer) !== undefined
            ? { initialPayer: input.requesterCohort.initialPayer ?? input.initialPayer }
            : {}),
        },
        input.now,
      );
    }
  }
  const annotated: string[] = [];
  for (const { recordId, expectedRevision } of input.records) {
    const current = readRecord(db, recordId);
    if (
      !current ||
      current.revision !== expectedRevision ||
      current.ownerSessionKey !== input.ownerSessionKey ||
      current.kind !== "delegate" ||
      current.status !== "queued" ||
      current.cancelRequestedAt !== undefined ||
      parseState(current.stateJson) === undefined
    ) {
      continue;
    }
    adoptUnidentifiedFold(db, current, input.now);
    bindMember(db, current, input.cohortId);
    writeFoldProjection(db, current, input.now);
    annotated.push(recordId);
  }
  return {
    outcome: "minted",
    annotatedRecordIds: annotated,
    ...commitFacts(db, [input.ownerSessionKey], []),
  };
}

/**
 * Record the payer's intent on every unpaid cohort the claimed rows carry, plus
 * any named cohort. A cohort another payer already holds is skipped, so two
 * claimants never both charge it.
 */
export function claimFoldPaymentInDatabase(
  db: EngineConnection,
  input: ContinuationFoldPaymentClaimInput,
): ContinuationFoldPaymentClaim {
  const cohortIds = new Set(input.cohortIds);
  for (const recordId of input.recordIds) {
    const current = readRecord(db, recordId);
    if (!current || current.ownerSessionKey !== input.ownerSessionKey) {
      continue;
    }
    adoptUnidentifiedFold(db, current, input.now);
    for (const cohort of boundCohorts(db, current)) {
      cohortIds.add(cohort.cohortId);
    }
  }
  for (const cohortId of input.excludeCohortIds) {
    cohortIds.delete(cohortId);
  }
  const claimed: ContinuationFoldPaymentClaim["claimed"][number][] = [];
  const skipped: ContinuationFoldCohort[] = [];
  for (const cohortId of [...cohortIds].toSorted()) {
    const cohort = readCohort(db, cohortId);
    if (!cohort || cohort.ownerSessionKey !== input.ownerSessionKey) {
      continue;
    }
    if (cohort.state !== "unpaid") {
      skipped.push(cohort);
      continue;
    }
    // NEVER bind a NULL target from a later occupant for any cohort (event or unidentified).
    // Every unpaid cohort must already carry its own durable origin target.
    const boundTargetSessionId = cohort.targetSessionId;
    const boundTargetChainId = cohort.targetChainId;
    const boundTargetLifecycleRevision = cohort.targetLifecycleRevision;
    executeSqliteQuerySync(
      db,
      custodyDb(db)
        .updateTable(CONTINUATION_FOLD_COHORTS_TABLE)
        .set({
          state: "paying",
          payer: input.payer,
          target_session_id: boundTargetSessionId ?? null,
          target_chain_id: boundTargetChainId ?? null,
          updated_at: input.now,
        })
        .where("cohort_id", "=", cohortId)
        .where("state", "=", "unpaid"),
    );
    if (boundTargetLifecycleRevision !== undefined || cohort.targetAgentId !== undefined) {
      upsertCohortTarget(
        db,
        cohortId,
        boundTargetLifecycleRevision,
        cohort.amountUnknown,
        cohort.targetAgentId,
      );
    }
    const olderBuildCopies = executeSqliteQuerySync(
      db,
      custodyDb(db)
        .selectFrom(CONTINUATION_FOLD_COHORT_MEMBERS_TABLE)
        .innerJoin(
          CONTINUATION_RECORDS_TABLE,
          `${CONTINUATION_RECORDS_TABLE}.record_id`,
          `${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.record_id`,
        )
        .select(`${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.record_id`)
        .where(`${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.cohort_id`, "=", cohortId)
        .whereRef(
          `${CONTINUATION_RECORDS_TABLE}.revision`,
          "<>",
          `${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.record_revision`,
        ),
    ).rows.length;
    claimed.push({
      ...cohort,
      state: "paying",
      payer: input.payer,
      ...(boundTargetSessionId !== undefined ? { targetSessionId: boundTargetSessionId } : {}),
      ...(boundTargetChainId !== undefined ? { targetChainId: boundTargetChainId } : {}),
      ...(boundTargetLifecycleRevision !== undefined
        ? { targetLifecycleRevision: boundTargetLifecycleRevision }
        : {}),
      updatedAt: input.now,
      olderBuildCopies,
    });
  }
  return { claimed, skipped };
}

/**
 * The session entry carries these cohorts' receipts: clear every copy still bound
 * to its row's revision, wherever it was copied. A queued copy is rewritten. A
 * claimed copy keeps its binding to the now `paid` cohort, so its claimant's
 * revision stands and a recovered claim never charges it again. A row rewritten
 * since keeps its fold; it is no longer this cohort's.
 */
export function settleFoldPaymentInDatabase(
  db: EngineConnection,
  input: { cohortIds: readonly string[]; payer?: string; now: number },
): ContinuationFoldPaymentSettlement {
  const settled: string[] = [];
  const owners = new Set<string>();
  for (const cohortId of input.cohortIds) {
    const cohort = readCohort(db, cohortId);
    if (
      !cohort ||
      cohort.state === "unpaid" ||
      cohort.state === "paid" ||
      (input.payer !== undefined && cohort.payer !== input.payer)
    ) {
      continue;
    }
    executeSqliteQuerySync(
      db,
      custodyDb(db)
        .updateTable(CONTINUATION_FOLD_COHORTS_TABLE)
        .set({ state: "paid", updated_at: input.now })
        .where("cohort_id", "=", cohortId),
    );
    const members = executeSqliteQuerySync(
      db,
      custodyDb(db)
        .selectFrom(CONTINUATION_FOLD_COHORT_MEMBERS_TABLE)
        .select(["record_id", "record_revision"])
        .where("cohort_id", "=", cohortId)
        .orderBy("record_id"),
    ).rows;
    let claimedCopies = 0;
    for (const member of members) {
      const record = readRecord(db, member.record_id);
      const bound = record !== undefined && record.revision === member.record_revision;
      if (bound && record.status === "running") {
        claimedCopies += 1;
        continue;
      }
      executeSqliteQuerySync(
        db,
        custodyDb(db)
          .deleteFrom(CONTINUATION_FOLD_COHORT_MEMBERS_TABLE)
          .where("record_id", "=", member.record_id)
          .where("cohort_id", "=", cohortId),
      );
      if (bound && record.status === "queued") {
        writeFoldProjection(db, record, input.now);
        owners.add(record.ownerSessionKey);
      }
    }
    // Keep `paid` event cohorts as durable paid witnesses until retention pruning so a replay
    // across session/chain replacement can never charge the replacement entry.
    if (claimedCopies === 0 && cohort.origin !== "event") {
      executeSqliteQuerySync(
        db,
        custodyDb(db).deleteFrom(CONTINUATION_FOLD_COHORTS_TABLE).where("cohort_id", "=", cohortId),
      );
    }
    settled.push(cohortId);
  }
  return { settledCohortIds: settled, ...commitFacts(db, owners, []) };
}

/**
 * End a payer's intent (`paying → unpaid|held`) or atomically hold a stale unpaid cohort
 * (`unpaid → held` in one commit, with no intermediate `paying` state).
 */
export function releaseFoldPaymentInDatabase(
  db: EngineConnection,
  input: {
    cohortIds: readonly string[];
    payer?: string;
    from?: "unpaid" | "paying";
    to: "unpaid" | "held";
    now: number;
  },
): { releasedCohortIds: readonly string[] } {
  const expectedState = input.from ?? "paying";
  const released: string[] = [];
  for (const cohortId of input.cohortIds) {
    const cohort = readCohort(db, cohortId);
    if (
      !cohort ||
      cohort.state !== expectedState ||
      (expectedState === "paying" && input.payer !== undefined && cohort.payer !== input.payer)
    ) {
      continue;
    }
    // Preserve target_session_id and target_chain_id on release to `unpaid` so a later re-drive
    // can never rebind this debt to a replacement session or chain.
    executeSqliteQuerySync(
      db,
      custodyDb(db)
        .updateTable(CONTINUATION_FOLD_COHORTS_TABLE)
        .set(
          input.to === "unpaid"
            ? {
                state: "unpaid",
                payer: null,
                updated_at: input.now,
              }
            : expectedState === "unpaid"
              ? {
                  state: "held",
                  payer: input.payer ?? "stale-carrier-hold",
                  updated_at: input.now,
                }
              : { state: "held", updated_at: input.now },
        )
        .where("cohort_id", "=", cohortId)
        .where("state", "=", expectedState),
    );
    released.push(cohortId);
  }
  return { releasedCohortIds: released };
}

function hasLiveBoundMember(db: EngineConnection, cohortId: string): boolean {
  return (
    executeSqliteQueryTakeFirstSync(
      db,
      custodyDb(db)
        .selectFrom(CONTINUATION_FOLD_COHORT_MEMBERS_TABLE)
        .innerJoin(
          CONTINUATION_RECORDS_TABLE,
          `${CONTINUATION_RECORDS_TABLE}.record_id`,
          `${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.record_id`,
        )
        .select(`${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.record_id`)
        .where(`${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.cohort_id`, "=", cohortId)
        .whereRef(
          `${CONTINUATION_RECORDS_TABLE}.revision`,
          "=",
          `${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.record_revision`,
        )
        .where(`${CONTINUATION_RECORDS_TABLE}.status`, "in", LIVE_STATUSES)
        .limit(1),
    ) !== undefined
  );
}

function hasStaleMember(db: EngineConnection, cohortId: string): boolean {
  return (
    executeSqliteQueryTakeFirstSync(
      db,
      custodyDb(db)
        .selectFrom(CONTINUATION_FOLD_COHORT_MEMBERS_TABLE)
        .innerJoin(
          CONTINUATION_RECORDS_TABLE,
          `${CONTINUATION_RECORDS_TABLE}.record_id`,
          `${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.record_id`,
        )
        .select(`${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.record_id`)
        .where(`${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.cohort_id`, "=", cohortId)
        .whereRef(
          `${CONTINUATION_RECORDS_TABLE}.revision`,
          "<>",
          `${CONTINUATION_FOLD_COHORT_MEMBERS_TABLE}.record_revision`,
        )
        .limit(1),
    ) !== undefined
  );
}

export function listFoldCohortsInDatabase(
  db: EngineConnection,
  query: {
    states: readonly ContinuationFoldCohortState[];
    reconcilableUnpaidOnly?: boolean;
    staleUnpaidOnly?: boolean;
  },
): ContinuationFoldCohort[] {
  if (!tableExists(db, CONTINUATION_FOLD_COHORTS_TABLE) || query.states.length === 0) {
    return [];
  }
  const targetsById = readCohortTargetsById(db);
  const rows = executeSqliteQuerySync(
    db,
    custodyDb(db)
      .selectFrom(CONTINUATION_FOLD_COHORTS_TABLE)
      .selectAll()
      .where("state", "in", query.states)
      .orderBy("created_at")
      .orderBy("cohort_id"),
  ).rows.map((row) => decodeCohortRow(row, targetsById.get(row.cohort_id)));
  if (!tableExists(db, CONTINUATION_FOLD_COHORT_MEMBERS_TABLE)) {
    return rows;
  }
  if (query.reconcilableUnpaidOnly) {
    // An unpaid cohort with no live bound carrier and no stale (older-build rewritten) membership
    // either had zero queued members at annotation or its carriers terminalized via exception
    // fallback; reconciliation owns paying or holding it.
    // A paired requester cohort (`continuation-fold-req-*`) is ONLY reconcilable for payment when
    // its paired child cohort is ALREADY `paid` (matching durable child debit/receipt).
    return rows.filter((cohort) => {
      if (hasLiveBoundMember(db, cohort.cohortId) || hasStaleMember(db, cohort.cohortId)) {
        return false;
      }
      const childId = pairedChildCohortId(cohort.cohortId);
      if (childId !== undefined) {
        return readCohort(db, childId)?.state === "paid";
      }
      return true;
    });
  }
  if (query.staleUnpaidOnly) {
    // Hold unpaid cohorts whose carriers all went stale under an older writer, AND any unpaid
    // requester cohort whose paired child cohort ended `held` OR is absent (e.g. an orphaned
    // prior-format R7 requester cohort whose digest cannot be paired to a durable child debit).
    return rows.filter((cohort) => {
      const childId = pairedChildCohortId(cohort.cohortId);
      if (childId !== undefined) {
        const pairedChild = readCohort(db, childId);
        if (pairedChild === undefined || pairedChild.state === "held") {
          return true;
        }
      }
      return !hasLiveBoundMember(db, cohort.cohortId) && hasStaleMember(db, cohort.cohortId);
    });
  }
  return rows;
}

/**
 * Retention pruning for terminal (`paid` and `held`) cohorts once past the retention
 * window and no live row carries them at its current revision. Unpaid cohorts are
 * NEVER pruned here — reconciliation owns paying or visibly holding every unpaid cohort.
 */
export function pruneOrphanFoldCohortsInDatabase(
  db: EngineConnection,
  input: { unpaidCreatedBefore: number; heldUpdatedBefore: number },
): { dropped: readonly ContinuationFoldCohort[] } {
  if (!tableExists(db, CONTINUATION_FOLD_COHORTS_TABLE)) {
    return { dropped: [] };
  }
  // Never silently age-prune unresolved held requester cohorts regardless of which
  // payer held them (e.g. `requester-incarnation-unproven` or a payment-attempt payer
  // after target rotation): they represent unresolved debt and stay durably visible
  // in `continuation_fold_cohorts` until an explicit operator/maintenance disposition
  // settles or retires them.
  const dropped = listFoldCohortsInDatabase(db, { states: ["held", "paid"] }).filter(
    (cohort) =>
      !(
        cohort.state === "held" &&
        (cohort.payer === "requester-incarnation-unproven" ||
          cohort.cohortId.startsWith("continuation-fold-req-"))
      ) &&
      cohort.updatedAt < input.heldUpdatedBefore &&
      !hasLiveBoundMember(db, cohort.cohortId),
  );
  for (const cohort of dropped) {
    executeSqliteQuerySync(
      db,
      custodyDb(db)
        .deleteFrom(CONTINUATION_FOLD_COHORTS_TABLE)
        .where("cohort_id", "=", cohort.cohortId),
    );
  }
  return { dropped };
}
