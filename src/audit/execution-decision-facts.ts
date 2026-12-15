import type { Selectable } from "kysely";
import { validateDecisionReceiptV1 } from "../../packages/gateway-protocol/src/audit-run-validators.js";
import type { DecisionReceiptV1 } from "../../packages/gateway-protocol/src/schema/audit-run.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { normalizeSqliteNumber } from "../infra/sqlite-number.js";
import { stageSqliteTransactionState } from "../infra/sqlite-transaction.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB as OpenClawStateKyselyDatabase } from "../state/openclaw-state-db.generated.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
  type OpenClawStateDatabaseOptions,
} from "../state/openclaw-state-db.js";
import { createOpenClawStateSchemaEnsurer } from "../state/openclaw-state-feature-schema-ensure.js";

type ExecutionDecisionDatabase = Pick<
  OpenClawStateKyselyDatabase,
  "execution_decision_facts" | "execution_identity_contexts"
>;
type ExecutionDecisionRow = Selectable<OpenClawStateKyselyDatabase["execution_decision_facts"]>;
type ExecutionDecisionMetadataRow = Omit<ExecutionDecisionRow, "receipt_json"> & {
  payload_bytes: number;
  bounded_receipt_json: string | null;
};
type ExecutionDecisionFactCursor = { occurredAt: number; rowId: number };
type ExecutionDecisionFactPageEntry = {
  receipt: DecisionReceiptV1;
  selectorId: string;
};
type ExecutionDecisionFactPage = {
  entries: ExecutionDecisionFactPageEntry[];
  receipts: DecisionReceiptV1[];
  nextCursor?: ExecutionDecisionFactCursor;
};

const EXECUTION_DECISION_FACT_MAX_BYTES = 16 * 1024;
const EXECUTION_DECISION_FACT_RETENTION_MS = 30 * 24 * 60 * 60_000;
const EXECUTION_DECISION_FACT_MAX_ROWS = 250_000;
const EXECUTION_DECISION_FACT_PRUNE_BATCH_ROWS = 1_024;
const EXECUTION_DECISION_FACT_SUMMARY_MAX_ROWS = 128;
const EXECUTION_DECISION_SELECTOR_PREFIX = "decision-fact:";

type ExecutionDecisionRetentionState = {
  rowCount: number;
  nextExpiryAt: number;
};

const decisionFactRetention = new WeakMap<EngineConnection, ExecutionDecisionRetentionState>();

const ensureExecutionDecisionFactSchema = createOpenClawStateSchemaEnsurer({
  table: "execution_decision_facts",
  indexes: [
    "execution_decision_facts_cursor_id_idx",
    "execution_decision_facts_context_occurred_idx",
    "execution_decision_facts_run_occurred_idx",
  ],
  endMarker: "  ON execution_decision_facts (run_id, occurred_at, receipt_id);\n",
  operationLabel: "audit.execution-decision.schema.ensure",
});

type ExecutionDecisionFactOptions = OpenClawStateDatabaseOptions & {
  now?: number;
  limits?: { maxRows: number; pruneBatchRows: number };
};

function decisionDb(db: EngineConnection) {
  return getNodeSqliteKysely<ExecutionDecisionDatabase>(db);
}

function parseDecisionRow(row: ExecutionDecisionRow): DecisionReceiptV1 {
  const bytes = normalizeSqliteNumber(row.receipt_bytes);
  const occurredAt = normalizeSqliteNumber(row.occurred_at);
  if (
    typeof row.receipt_json !== "string" ||
    bytes === undefined ||
    Buffer.byteLength(row.receipt_json, "utf8") !== bytes ||
    bytes > EXECUTION_DECISION_FACT_MAX_BYTES ||
    occurredAt === undefined
  ) {
    throw new Error("invalid decision fact payload bounds");
  }
  const parsed = JSON.parse(row.receipt_json) as unknown;
  if (!validateDecisionReceiptV1(parsed)) {
    throw new Error("invalid decision fact payload schema");
  }
  if (
    parsed.receiptId !== row.receipt_id ||
    parsed.contextId !== row.context_id ||
    parsed.executionId !== row.execution_id ||
    parsed.runId !== row.run_id ||
    (parsed.actionId ?? null) !== row.action_id ||
    parsed.action.family !== row.action_family ||
    parsed.decision.outcome !== row.decision_outcome ||
    parsed.decision.reasonCode !== row.reason_code ||
    parsed.enforcement.coverageState !== row.coverage_state ||
    parsed.source.owner !== row.owner ||
    parsed.source.recordRef !== row.source_ref ||
    parsed.occurredAt !== occurredAt ||
    JSON.stringify(parsed) !== row.receipt_json
  ) {
    throw new Error("decision fact payload disagrees with indexed columns");
  }
  return parsed;
}

function unknownDecisionReceipt(
  row: Omit<ExecutionDecisionRow, "receipt_json">,
  reasonCode: string,
  missingEvidence: string,
): DecisionReceiptV1 {
  return {
    schemaVersion: 1,
    receiptId: row.receipt_id,
    contextId: row.context_id,
    executionId: row.execution_id,
    runId: row.run_id,
    ...(row.action_id ? { actionId: row.action_id } : {}),
    occurredAt: normalizeSqliteNumber(row.occurred_at) ?? 0,
    action: { family: row.action_family, operation: "decision" },
    decision: { outcome: "unknown", reasonCode },
    enforcement: {
      coverageState: "unknown",
      policyRefs: [],
      grantRefs: [],
      contextFieldsUsed: [],
    },
    source: {
      owner: row.owner,
      recordRef: row.source_ref,
      decisionBoundary: "execution-decision-facts",
    },
    missingEvidence: [missingEvidence],
    remediation: [
      {
        code: "inspect_state_integrity",
        text: "Run openclaw doctor and inspect the shared state database before trusting this decision.",
      },
    ],
  };
}

type ExecutionDecisionContext = Pick<DecisionReceiptV1, "contextId" | "executionId" | "runId">;

function hasExactExecutionContext(
  db: EngineConnection,
  context: ExecutionDecisionContext,
): boolean {
  if (!tableExists(db, "execution_identity_contexts")) {
    return false;
  }
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      db,
      decisionDb(db)
        .selectFrom("execution_identity_contexts")
        .select("context_id")
        .where("context_id", "=", context.contextId)
        .where("execution_id", "=", context.executionId)
        .where("run_id", "=", context.runId),
    ),
  );
}

function deleteExpiredDecisionFacts(db: EngineConnection, now: number, limit: number) {
  const kysely = decisionDb(db);
  const expiredIds = kysely
    .selectFrom("execution_decision_facts")
    .select("receipt_id")
    .where("occurred_at", "<", now - EXECUTION_DECISION_FACT_RETENTION_MS)
    .orderBy("occurred_at", "asc")
    .orderBy("receipt_id", "asc")
    .limit(limit);
  return executeSqliteQuerySync(
    db,
    kysely.deleteFrom("execution_decision_facts").where("receipt_id", "in", expiredIds),
  );
}

function readDecisionFactRetention(db: EngineConnection): ExecutionDecisionRetentionState {
  const row = executeSqliteQueryTakeFirstSync(
    db,
    decisionDb(db)
      .selectFrom("execution_decision_facts")
      .select((eb) => [
        eb.fn.countAll<number>().as("count"),
        eb.fn.min<number | null>("occurred_at").as("oldest"),
      ]),
  );
  return {
    rowCount: normalizeSqliteNumber(row?.count ?? null) ?? 0,
    nextExpiryAt:
      (normalizeSqliteNumber(row?.oldest ?? null) ?? Number.POSITIVE_INFINITY) +
      EXECUTION_DECISION_FACT_RETENTION_MS,
  };
}

function deleteOverflowDecisionFacts(db: EngineConnection, limit: number) {
  const kysely = decisionDb(db);
  const overflowIds = kysely
    .selectFrom("execution_decision_facts")
    .select("receipt_id")
    .orderBy("occurred_at", "asc")
    .orderBy("receipt_id", "asc")
    .limit(limit);
  return executeSqliteQuerySync(
    db,
    kysely.deleteFrom("execution_decision_facts").where("receipt_id", "in", overflowIds),
  );
}

function pruneDecisionFactsAfterInsert(
  db: EngineConnection,
  now: number,
  insertedAt: number,
  customLimits?: { maxRows: number; pruneBatchRows: number },
): void {
  stageSqliteTransactionState(db, {
    commit: () => {},
    rollback: () => decisionFactRetention.delete(db),
    invalidate: () => decisionFactRetention.delete(db),
  });
  if (customLimits) {
    decisionFactRetention.delete(db);
    const expired = deleteExpiredDecisionFacts(db, now, customLimits.pruneBatchRows);
    const remaining = Math.max(
      0,
      customLimits.pruneBatchRows - Number(expired.numAffectedRows ?? 0n),
    );
    if (remaining === 0) {
      return;
    }
    const rowCount = readDecisionFactRetention(db).rowCount;
    const overflow = Math.min(remaining, Math.max(0, rowCount - customLimits.maxRows));
    if (overflow > 0) {
      deleteOverflowDecisionFacts(db, overflow);
    }
    return;
  }
  const cached = decisionFactRetention.get(db);
  let retention = cached
    ? {
        rowCount: cached.rowCount + 1,
        nextExpiryAt: Math.min(
          cached.nextExpiryAt,
          insertedAt + EXECUTION_DECISION_FACT_RETENTION_MS,
        ),
      }
    : readDecisionFactRetention(db);
  let remaining = EXECUTION_DECISION_FACT_PRUNE_BATCH_ROWS;
  let pruned = false;
  if (retention.nextExpiryAt < now) {
    const expired = deleteExpiredDecisionFacts(db, now, remaining);
    const deleted = Number(expired.numAffectedRows ?? 0n);
    retention.rowCount = Math.max(0, retention.rowCount - deleted);
    remaining = Math.max(0, remaining - deleted);
    pruned = true;
  }
  if (remaining > 0 && retention.rowCount > EXECUTION_DECISION_FACT_MAX_ROWS) {
    retention = readDecisionFactRetention(db);
    if (retention.rowCount > EXECUTION_DECISION_FACT_MAX_ROWS) {
      const retainedTarget = Math.max(
        0,
        EXECUTION_DECISION_FACT_MAX_ROWS - EXECUTION_DECISION_FACT_PRUNE_BATCH_ROWS,
      );
      const overflow = Math.min(remaining, Math.max(0, retention.rowCount - retainedTarget));
      if (overflow > 0) {
        const deleted = Number(deleteOverflowDecisionFacts(db, overflow).numAffectedRows ?? 0n);
        retention.rowCount = Math.max(0, retention.rowCount - deleted);
        pruned = pruned || deleted > 0;
      }
    }
  }
  if (pruned) {
    retention = readDecisionFactRetention(db);
  }
  decisionFactRetention.set(db, retention);
}

export function recordExecutionDecisionFactInDatabase(
  receipt: unknown,
  options: ExecutionDecisionFactOptions & { database: OpenClawStateDatabase },
): "inserted" | "existing" {
  if (!validateDecisionReceiptV1(receipt)) {
    throw new Error("execution decision fact must match DecisionReceiptV1");
  }
  if (receipt.source.owner === "operator_approvals") {
    throw new Error("operator approvals must be read from their owner-native table");
  }
  const opened = openOpenClawStateDatabase(options);
  if (!hasExactExecutionContext(opened.db, receipt)) {
    throw new Error("execution decision fact requires an exact retained execution context");
  }
  const receiptJson = JSON.stringify(receipt);
  const receiptBytes = Buffer.byteLength(receiptJson, "utf8");
  if (receiptBytes > EXECUTION_DECISION_FACT_MAX_BYTES) {
    throw new Error("execution decision fact exceeds 16 KiB");
  }
  ensureExecutionDecisionFactSchema(options);
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const kysely = decisionDb(db);
      const existing = executeSqliteQueryTakeFirstSync(
        db,
        kysely
          .selectFrom("execution_decision_facts")
          .select(["receipt_json"])
          .where("receipt_id", "=", receipt.receiptId),
      );
      if (existing) {
        if (existing.receipt_json !== receiptJson) {
          throw new Error("execution decision fact id conflicts with retained state");
        }
        return "existing" as const;
      }
      executeSqliteQuerySync(
        db,
        kysely.insertInto("execution_decision_facts").values((eb) => ({
          cursor_id: eb
            .selectFrom("execution_decision_facts")
            .select((inner) =>
              inner(inner.fn.coalesce(inner.fn.max<number>("cursor_id"), inner.val(0)), "+", 1).as(
                "cursor_id",
              ),
            ),
          receipt_id: receipt.receiptId,
          context_id: receipt.contextId,
          execution_id: receipt.executionId,
          run_id: receipt.runId,
          action_id: receipt.actionId ?? null,
          action_family: receipt.action.family,
          decision_outcome: receipt.decision.outcome,
          coverage_state: receipt.enforcement.coverageState,
          reason_code: receipt.decision.reasonCode,
          owner: receipt.source.owner,
          source_ref: receipt.source.recordRef,
          occurred_at: receipt.occurredAt,
          receipt_bytes: receiptBytes,
          receipt_json: receiptJson,
        })),
      );
      pruneDecisionFactsAfterInsert(
        db,
        options.now ?? Date.now(),
        receipt.occurredAt,
        options.limits,
      );
      return "inserted" as const;
    },
    options,
    { operationLabel: "audit.execution-decision.record" },
  );
}

function retainedDecisionFactsForContextQuery(
  db: EngineConnection,
  contextId: string,
  now: number,
) {
  return decisionDb(db)
    .selectFrom("execution_decision_facts")
    .where("context_id", "=", contextId)
    .where("occurred_at", ">=", now - EXECUTION_DECISION_FACT_RETENTION_MS);
}

function executionDecisionSelectorId(row: ExecutionDecisionMetadataRow): string {
  const rowId = normalizeSqliteNumber(row.cursor_id);
  if (rowId === undefined || rowId < 1) {
    throw new Error("invalid execution decision fact cursor id");
  }
  return `${EXECUTION_DECISION_SELECTOR_PREFIX}${rowId}`;
}

function retainedDecisionFactMetadata(params: {
  db: EngineConnection;
  contextId: string;
  now: number;
  after?: ExecutionDecisionFactCursor;
  offset?: number;
  limit: number;
}): ExecutionDecisionMetadataRow[] {
  const boundary = params.after
    ? executeSqliteQueryTakeFirstSync(
        params.db,
        decisionDb(params.db)
          .selectFrom("execution_decision_facts")
          .select(["receipt_id", "occurred_at"])
          .where("cursor_id", "=", params.after.rowId)
          .where("context_id", "=", params.contextId)
          .where("occurred_at", "=", params.after.occurredAt),
      )
    : undefined;
  if (params.after && !boundary) {
    throw new Error("execution decision cursor is no longer retained");
  }
  return executeSqliteQuerySync(
    params.db,
    retainedDecisionFactsForContextQuery(params.db, params.contextId, params.now)
      .$if(boundary !== undefined, (query) =>
        query.where((eb) =>
          eb.or([
            eb("occurred_at", ">", boundary!.occurred_at),
            eb.and([
              eb("occurred_at", "=", boundary!.occurred_at),
              eb("receipt_id", ">", boundary!.receipt_id),
            ]),
          ]),
        ),
      )
      .select([
        "cursor_id",
        "receipt_id",
        "context_id",
        "execution_id",
        "run_id",
        "action_id",
        "action_family",
        "decision_outcome",
        "coverage_state",
        "reason_code",
        "owner",
        "source_ref",
        "occurred_at",
        "receipt_bytes",
      ])
      .select((eb) => {
        const payloadBytes = eb.fn<number>("octet_length", ["receipt_json"]);
        return [
          payloadBytes.as("payload_bytes"),
          eb
            .case()
            .when(payloadBytes, "<=", EXECUTION_DECISION_FACT_MAX_BYTES)
            .then(eb.ref("receipt_json"))
            .else(null)
            .end()
            .as("bounded_receipt_json"),
        ];
      })
      .orderBy("occurred_at", "asc")
      .orderBy("receipt_id", "asc")
      .$if(params.offset !== undefined, (query) => query.offset(params.offset!))
      .limit(params.limit),
  ).rows;
}

function projectDecisionRow(
  row: ExecutionDecisionRow,
  context: ExecutionDecisionContext,
): DecisionReceiptV1 {
  try {
    const receipt = parseDecisionRow(row);
    return receipt.contextId === context.contextId &&
      receipt.executionId === context.executionId &&
      receipt.runId === context.runId
      ? receipt
      : unknownDecisionReceipt(
          row,
          "decision_fact_execution_link_mismatch",
          "decision.execution_link",
        );
  } catch {
    return unknownDecisionReceipt(row, "decision_fact_record_corrupt", "decision.fact.valid");
  }
}

function projectDecisionMetadata(
  metadata: ExecutionDecisionMetadataRow,
  context: ExecutionDecisionContext,
): DecisionReceiptV1 {
  if (metadata.payload_bytes > EXECUTION_DECISION_FACT_MAX_BYTES) {
    return unknownDecisionReceipt(
      metadata,
      "decision_fact_payload_bounded",
      "decision.fact.payload_bounded",
    );
  }
  return typeof metadata.bounded_receipt_json === "string"
    ? projectDecisionRow({ ...metadata, receipt_json: metadata.bounded_receipt_json }, context)
    : unknownDecisionReceipt(metadata, "decision_fact_record_corrupt", "decision.fact.valid");
}

export function summarizeExecutionDecisionFactsForContextInDatabase(
  db: EngineConnection,
  params: {
    context: ExecutionDecisionContext;
    now?: number;
  },
): {
  count: number;
  coverageState?: "enforced" | "unknown" | "unsupported";
  missingEvidence: string[];
} {
  if (!tableExists(db, "execution_decision_facts")) {
    return { count: 0, missingEvidence: [] };
  }
  const metadataRows = retainedDecisionFactMetadata({
    db,
    contextId: params.context.contextId,
    now: params.now ?? Date.now(),
    limit: EXECUTION_DECISION_FACT_SUMMARY_MAX_ROWS + 1,
  });
  const count = metadataRows.length;
  if (count === 0) {
    return { count: 0, missingEvidence: [] };
  }
  if (count > EXECUTION_DECISION_FACT_SUMMARY_MAX_ROWS) {
    return {
      count,
      coverageState: "unknown" as const,
      missingEvidence: ["decision.fact.summary_bounded"],
    };
  }
  const receipts = metadataRows.map((metadata) =>
    projectDecisionMetadata(metadata, params.context),
  );
  const coverage = new Set(receipts.map((receipt) => receipt.enforcement.coverageState));
  return {
    count,
    ...(coverage.has("unsupported")
      ? { coverageState: "unsupported" as const }
      : coverage.has("unknown")
        ? { coverageState: "unknown" as const }
        : coverage.has("enforced")
          ? { coverageState: "enforced" as const }
          : {}),
    missingEvidence: [
      ...new Set(receipts.flatMap((receipt) => receipt.missingEvidence)),
    ].toSorted(),
  };
}

export function hasExecutionDecisionFactsForRunInDatabase(
  db: EngineConnection,
  params: {
    runId: string;
    now?: number;
  },
): boolean {
  if (!tableExists(db, "execution_decision_facts")) {
    return false;
  }
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      db,
      decisionDb(db)
        .selectFrom("execution_decision_facts")
        .select("receipt_id")
        .where("run_id", "=", params.runId)
        .where(
          "occurred_at",
          ">=",
          (params.now ?? Date.now()) - EXECUTION_DECISION_FACT_RETENTION_MS,
        )
        .limit(1),
    ),
  );
}

export function pageExecutionDecisionFactsForContextInDatabase(
  db: EngineConnection,
  params: {
    context: ExecutionDecisionContext;
    after?: ExecutionDecisionFactCursor;
    offset?: number;
    limit: number;
    now?: number;
  },
): ExecutionDecisionFactPage {
  if (!tableExists(db, "execution_decision_facts")) {
    return { entries: [], receipts: [] };
  }
  const metadataRows = retainedDecisionFactMetadata({
    db,
    contextId: params.context.contextId,
    now: params.now ?? Date.now(),
    after: params.after,
    offset: params.offset,
    limit: params.limit + 1,
  });
  const pageMetadata = metadataRows.slice(0, params.limit);
  const entries = pageMetadata.map((metadata) => ({
    receipt: projectDecisionMetadata(metadata, params.context),
    selectorId: executionDecisionSelectorId(metadata),
  }));
  const last = pageMetadata.at(-1);
  return {
    entries,
    receipts: entries.map((entry) => entry.receipt),
    ...(metadataRows.length > params.limit && last
      ? {
          nextCursor: {
            occurredAt: normalizeSqliteNumber(last.occurred_at) ?? 0,
            rowId: last.cursor_id,
          },
        }
      : {}),
  };
}

export function pruneExpiredExecutionDecisionFactsInDatabase(params: {
  now?: number;
  database: OpenClawStateDatabaseOptions & { database: OpenClawStateDatabase };
}): number {
  const databaseOptions = params.database;
  const database = openOpenClawStateDatabase(databaseOptions);
  if (!tableExists(database.db, "execution_decision_facts")) {
    return 0;
  }
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      decisionFactRetention.delete(db);
      return Number(
        deleteExpiredDecisionFacts(
          db,
          params.now ?? Date.now(),
          EXECUTION_DECISION_FACT_PRUNE_BATCH_ROWS,
        ).numAffectedRows ?? 0n,
      );
    },
    { ...databaseOptions, database },
    { operationLabel: "audit.execution-decision.maintenance" },
  );
}
