import type { Selectable } from "kysely";
import { validateExecutionIdentityContextV1 } from "../../packages/gateway-protocol/src/audit-run-validators.js";
import type { ExecutionIdentityContextV1 } from "../../packages/gateway-protocol/src/schema/audit-run.js";
import { hasOperatorApprovalReceiptsForRunInDatabase } from "../gateway/operator-approval-store.receipts.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { normalizeSqliteNumber } from "../infra/sqlite-number.js";
import { stageSqliteTransactionState } from "../infra/sqlite-transaction.js";
import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB as OpenClawStateKyselyDatabase } from "../state/openclaw-state-db.generated.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
  type OpenClawStateDatabaseOptions,
} from "../state/openclaw-state-db.js";
import { createOpenClawStateSchemaEnsurer } from "../state/openclaw-state-feature-schema-ensure.js";
import { clearAuditIdentityKeyCacheForDatabase } from "./audit-identity.js";
import { hasExecutionDecisionFactsForRunInDatabase } from "./execution-decision-facts.js";
import {
  ExecutionDecisionCursorError,
  presentExecutionDecisionReceiptsInDatabase,
} from "./execution-decision-receipts.js";
import {
  parseExecutionIdentityAdmissionWork,
  type ExecutionIdentityAdmissionEnvelope,
  type ExecutionIdentityAdmissionToken,
} from "./execution-identity-admission.js";
import {
  buildExecutionIdentityContext,
  ensureBoundedExecutionIdentityRef,
  freezeExecutionIdentityContext,
} from "./execution-identity-context-build.js";
import type {
  ExecutionIdentityInspectionParams,
  ExecutionIdentityInspectionQuery,
  InternalAuditRunInspectResult,
} from "./execution-identity-inspection.types.js";
import type { OwnerLifecycleSchemaFacts } from "./execution-owner-lifecycle-receipts.js";

type ExecutionIdentityDatabase = Pick<
  OpenClawStateKyselyDatabase,
  "audit_events" | "execution_identity_contexts"
>;
type ExecutionIdentityRow = Selectable<OpenClawStateKyselyDatabase["execution_identity_contexts"]>;

const EXECUTION_IDENTITY_CONTEXT_MAX_BYTES = 16 * 1024;
const EXECUTION_IDENTITY_CONTEXT_RETENTION_MS = 30 * 24 * 60 * 60_000;
const EXECUTION_IDENTITY_CONTEXT_MAX_ROWS = 100_000;
const EXECUTION_IDENTITY_CONTEXT_PRUNE_BATCH_ROWS = 1_024;
const EXECUTION_IDENTITY_HMAC_REF_RE = /^hmac-sha256:v1:[a-f0-9]{32}:[a-f0-9]{64}$/u;

type ExecutionIdentityRetentionState = {
  rowCount: number;
  nextExpiryAt: number;
};

const executionIdentityContextRetention = new WeakMap<
  EngineConnection,
  ExecutionIdentityRetentionState
>();

const ensureExecutionIdentityContextSchema = createOpenClawStateSchemaEnsurer({
  table: "execution_identity_contexts",
  indexes: ["execution_identity_contexts_run_created_idx"],
  endMarker: "  ON execution_identity_contexts (run_id, created_at, execution_id);\n",
  operationLabel: "audit.execution-identity.schema.ensure",
});

type ExecutionIdentityStoreOptions = OpenClawStateDatabaseOptions & {
  now?: number;
  limits?: {
    maxRows: number;
    pruneBatchRows: number;
  };
};

export type ExecutionIdentityInspectionSchemaFacts = OwnerLifecycleSchemaFacts &
  Readonly<{ executionIdentityContexts: boolean; auditEvents: boolean }>;

type ExecutionIdentityReadOptions = OpenClawStateDatabaseOptions & {
  now?: number;
};

type ExecutionIdentityContextReadResult =
  | { status: "found"; context: ExecutionIdentityContextV1 }
  | { status: "expired"; runId: string }
  | { status: "missing" }
  | { status: "corrupt"; runId: string; reasonCode: "identity_context_corrupt" };

function executionIdentityDb(db: EngineConnection) {
  return getNodeSqliteKysely<ExecutionIdentityDatabase>(db);
}

function parseExecutionIdentityRow(row: ExecutionIdentityRow): ExecutionIdentityContextV1 {
  if (
    typeof row.context_json !== "string" ||
    Buffer.byteLength(row.context_json, "utf8") !== normalizeSqliteNumber(row.context_bytes) ||
    Buffer.byteLength(row.context_json, "utf8") > EXECUTION_IDENTITY_CONTEXT_MAX_BYTES
  ) {
    throw new Error("invalid context payload bounds");
  }
  const parsed = JSON.parse(row.context_json) as unknown;
  if (!validateExecutionIdentityContextV1(parsed)) {
    throw new Error("invalid context payload schema");
  }
  if (
    parsed.contextId !== row.context_id ||
    parsed.executionId !== row.execution_id ||
    parsed.runId !== row.run_id ||
    parsed.createdAt !== normalizeSqliteNumber(row.created_at) ||
    parsed.coverageState !== row.coverage_state ||
    JSON.stringify(parsed) !== row.context_json ||
    !EXECUTION_IDENTITY_HMAC_REF_RE.test(parsed.trustDomain.domainRef) ||
    !EXECUTION_IDENTITY_HMAC_REF_RE.test(parsed.runtimeInstance.runtimeRef)
  ) {
    throw new Error("context payload disagrees with indexed columns");
  }
  return freezeExecutionIdentityContext(parsed);
}

function readRowByExecutionId(
  db: EngineConnection,
  executionId: string,
): ExecutionIdentityRow | undefined {
  return executeSqliteQueryTakeFirstSync(
    db,
    executionIdentityDb(db)
      .selectFrom("execution_identity_contexts")
      .selectAll()
      .where("execution_id", "=", executionId),
  );
}

function selectRowsByRunId(
  db: EngineConnection,
  runId: string,
  now: number,
  offset: number,
  limit: number,
) {
  return executionIdentityDb(db)
    .selectFrom("execution_identity_contexts")
    .where("run_id", "=", runId)
    .where("created_at", ">=", now - EXECUTION_IDENTITY_CONTEXT_RETENTION_MS)
    .orderBy("created_at", "asc")
    .orderBy("execution_id", "asc")
    .offset(offset)
    .limit(limit);
}

function deleteExpiredExecutionIdentityContexts(db: EngineConnection, now: number, limit: number) {
  const kysely = executionIdentityDb(db);
  const expiredIds = kysely
    .selectFrom("execution_identity_contexts")
    .select("context_id")
    .where("created_at", "<", now - EXECUTION_IDENTITY_CONTEXT_RETENTION_MS)
    .orderBy("created_at", "asc")
    .orderBy("context_id", "asc")
    .limit(limit);
  return executeSqliteQuerySync(
    db,
    kysely.deleteFrom("execution_identity_contexts").where("context_id", "in", expiredIds),
  );
}

function readExecutionIdentityContextRetention(
  db: EngineConnection,
): ExecutionIdentityRetentionState {
  const row = executeSqliteQueryTakeFirstSync(
    db,
    executionIdentityDb(db)
      .selectFrom("execution_identity_contexts")
      .select((eb) => [
        eb.fn.countAll<number>().as("count"),
        eb.fn.min<number | null>("created_at").as("oldest"),
      ]),
  );
  return {
    rowCount: normalizeSqliteNumber(row?.count ?? null) ?? 0,
    nextExpiryAt:
      (normalizeSqliteNumber(row?.oldest ?? null) ?? Number.POSITIVE_INFINITY) +
      EXECUTION_IDENTITY_CONTEXT_RETENTION_MS,
  };
}

function deleteOverflowExecutionIdentityContexts(db: EngineConnection, limit: number) {
  const kysely = executionIdentityDb(db);
  const oldestOverflowIds = kysely
    .selectFrom("execution_identity_contexts")
    .select("context_id")
    .orderBy("created_at", "asc")
    .orderBy("context_id", "asc")
    .limit(limit);
  return executeSqliteQuerySync(
    db,
    kysely.deleteFrom("execution_identity_contexts").where("context_id", "in", oldestOverflowIds),
  );
}

function pruneExecutionIdentityContextsAfterInsert(
  db: EngineConnection,
  now: number,
  insertedAt: number,
  customLimits?: { maxRows: number; pruneBatchRows: number },
): void {
  stageSqliteTransactionState(db, {
    commit: () => {},
    rollback: () => executionIdentityContextRetention.delete(db),
    invalidate: () => executionIdentityContextRetention.delete(db),
  });
  if (customLimits) {
    executionIdentityContextRetention.delete(db);
    const expired = deleteExpiredExecutionIdentityContexts(db, now, customLimits.pruneBatchRows);
    const expiredCount = Number(expired.numAffectedRows ?? 0n);
    const remainingPruneBudget = Math.max(0, customLimits.pruneBatchRows - expiredCount);
    if (remainingPruneBudget === 0) {
      return;
    }
    const rowCount = readExecutionIdentityContextRetention(db).rowCount;
    const overflow = Math.min(remainingPruneBudget, Math.max(0, rowCount - customLimits.maxRows));
    if (overflow > 0) {
      deleteOverflowExecutionIdentityContexts(db, overflow);
    }
    return;
  }
  const cached = executionIdentityContextRetention.get(db);
  let retention = cached
    ? {
        rowCount: cached.rowCount + 1,
        nextExpiryAt: Math.min(
          cached.nextExpiryAt,
          insertedAt + EXECUTION_IDENTITY_CONTEXT_RETENTION_MS,
        ),
      }
    : readExecutionIdentityContextRetention(db);
  let remainingPruneBudget = EXECUTION_IDENTITY_CONTEXT_PRUNE_BATCH_ROWS;
  let pruned = false;
  if (retention.nextExpiryAt < now) {
    const expired = deleteExpiredExecutionIdentityContexts(db, now, remainingPruneBudget);
    const deleted = Number(expired.numAffectedRows ?? 0n);
    retention.rowCount = Math.max(0, retention.rowCount - deleted);
    remainingPruneBudget = Math.max(0, remainingPruneBudget - deleted);
    pruned = true;
  }
  if (remainingPruneBudget > 0 && retention.rowCount > EXECUTION_IDENTITY_CONTEXT_MAX_ROWS) {
    retention = readExecutionIdentityContextRetention(db);
    if (retention.rowCount > EXECUTION_IDENTITY_CONTEXT_MAX_ROWS) {
      const retainedTarget = Math.max(
        0,
        EXECUTION_IDENTITY_CONTEXT_MAX_ROWS - EXECUTION_IDENTITY_CONTEXT_PRUNE_BATCH_ROWS,
      );
      const overflow = Math.min(
        remainingPruneBudget,
        Math.max(0, retention.rowCount - retainedTarget),
      );
      if (overflow > 0) {
        const deleted = Number(
          deleteOverflowExecutionIdentityContexts(db, overflow).numAffectedRows ?? 0n,
        );
        retention.rowCount = Math.max(0, retention.rowCount - deleted);
        pruned = pruned || deleted > 0;
      }
    }
  }
  if (pruned) {
    retention = readExecutionIdentityContextRetention(db);
  }
  executionIdentityContextRetention.set(db, retention);
}

export function pruneExpiredExecutionIdentityContextsInDatabase(params: {
  now?: number;
  database: OpenClawStateDatabaseOptions & { database: OpenClawStateDatabase };
}): number {
  const databaseOptions = params.database;
  const database = openOpenClawStateDatabase(databaseOptions);
  if (!tableExists(database.db, "execution_identity_contexts")) {
    return 0;
  }
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      executionIdentityContextRetention.delete(db);
      const deleted = deleteExpiredExecutionIdentityContexts(
        db,
        params.now ?? Date.now(),
        EXECUTION_IDENTITY_CONTEXT_PRUNE_BATCH_ROWS,
      );
      return Number(deleted.numAffectedRows ?? 0n);
    },
    { ...databaseOptions, database },
    { operationLabel: "audit.execution-identity.context.maintenance" },
  );
}

function persistExecutionIdentityAdmissionEnvelope(
  envelope: ExecutionIdentityAdmissionEnvelope,
  options: ExecutionIdentityStoreOptions = {},
): ExecutionIdentityContextV1 {
  ensureExecutionIdentityContextSchema(options);
  const executionId = envelope.executionId;
  const opened = openOpenClawStateDatabase(options);
  const plannedContext = buildExecutionIdentityContext(opened.db, envelope, {
    contextId: envelope.contextId,
    createdAt: envelope.createdAt,
  });
  const plannedContextJson = JSON.stringify(plannedContext);
  const plannedContextBytes = Buffer.byteLength(plannedContextJson, "utf8");
  if (plannedContextBytes > EXECUTION_IDENTITY_CONTEXT_MAX_BYTES) {
    throw new Error("prepared execution identity context exceeds 16 KiB");
  }
  let transactionDatabase: EngineConnection | undefined;
  try {
    return runOpenClawStateWriteTransaction(
      ({ db }) => {
        transactionDatabase = db;
        const existing = readRowByExecutionId(db, executionId);
        if (existing) {
          const context = parseExecutionIdentityRow(existing);
          if (plannedContextJson !== existing.context_json) {
            throw new Error("execution identity context conflict for execution");
          }
          return context;
        }
        executeSqliteQuerySync(
          db,
          executionIdentityDb(db).insertInto("execution_identity_contexts").values({
            context_id: plannedContext.contextId,
            execution_id: plannedContext.executionId,
            run_id: plannedContext.runId,
            created_at: plannedContext.createdAt,
            coverage_state: plannedContext.coverageState,
            context_bytes: plannedContextBytes,
            context_json: plannedContextJson,
          }),
        );
        pruneExecutionIdentityContextsAfterInsert(
          db,
          options.now ?? Date.now(),
          plannedContext.createdAt,
          options.limits,
        );
        return plannedContext;
      },
      options,
      { operationLabel: "audit.execution-identity.context.record" },
    );
  } catch (error) {
    if (transactionDatabase) {
      clearAuditIdentityKeyCacheForDatabase(transactionDatabase);
    }
    throw error;
  }
}

function verifyExecutionIdentityAdmissionRetry(
  token: ExecutionIdentityAdmissionToken,
  options: ExecutionIdentityReadOptions = {},
): ExecutionIdentityContextV1 {
  const { db } = openOpenClawStateDatabase(options);
  if (!tableExists(db, "execution_identity_contexts")) {
    throw new Error("execution identity recovery evidence unavailable");
  }
  const existing = readRowByExecutionId(db, token.executionId);
  if (!existing) {
    throw new Error("execution identity recovery evidence unavailable");
  }
  const context = parseExecutionIdentityRow(existing);
  if (
    context.contextId !== token.contextId ||
    context.executionId !== token.executionId ||
    context.runId !== token.runId ||
    context.createdAt !== token.createdAt
  ) {
    throw new Error("execution identity context conflict for execution");
  }
  return context;
}

export function processExecutionIdentityAdmissionWorkInDatabase(
  input: unknown,
  options: ExecutionIdentityStoreOptions & { database: OpenClawStateDatabase },
): ExecutionIdentityContextV1 {
  const work = parseExecutionIdentityAdmissionWork(input);
  return work.kind === "capture"
    ? persistExecutionIdentityAdmissionEnvelope(work.envelope, options)
    : verifyExecutionIdentityAdmissionRetry(work.token, options);
}

function readExecutionIdentityContextByExecutionId(
  db: EngineConnection,
  executionId: string,
  now: number,
  schema: ExecutionIdentityInspectionSchemaFacts,
): ExecutionIdentityContextReadResult {
  const normalizedExecutionId = ensureBoundedExecutionIdentityRef(executionId, "execution id");
  if (!schema.executionIdentityContexts) {
    return { status: "missing" };
  }
  const row = readRowByExecutionId(db, normalizedExecutionId);
  if (!row) {
    return { status: "missing" };
  }
  const createdAt = normalizeSqliteNumber(row.created_at);
  if (createdAt !== undefined && createdAt < now - EXECUTION_IDENTITY_CONTEXT_RETENTION_MS) {
    return { status: "expired", runId: row.run_id };
  }
  try {
    return { status: "found", context: parseExecutionIdentityRow(row) };
  } catch {
    return { status: "corrupt", runId: row.run_id, reasonCode: "identity_context_corrupt" };
  }
}

function unavailableResult(params: {
  selector: { runId: string } | { executionId: string };
  resolvedRunId?: string;
  runStatus: "known" | "unknown";
  state: "unknown" | "unsupported";
  reasonCode: string;
  missingEvidence: string[];
  remediation: Array<{ code: string; text: string }>;
}): InternalAuditRunInspectResult {
  const run: InternalAuditRunInspectResult["run"] =
    "executionId" in params.selector
      ? {
          executionId: params.selector.executionId,
          ...(params.resolvedRunId ? { runId: params.resolvedRunId } : {}),
          status: params.runStatus,
        }
      : {
          runId: params.resolvedRunId ?? params.selector.runId,
          status: params.runStatus,
        };
  return {
    schemaVersion: 1,
    run,
    identity: {
      state: params.state,
      reasonCode: params.reasonCode,
      missingEvidence: params.missingEvidence,
      remediation: params.remediation,
    },
    decisions: [],
    decisionDisplays: [],
    coverage: { state: params.state, missingEvidence: params.missingEvidence },
  };
}

function unavailableIdentityContext(
  selector: { runId: string } | { executionId: string },
  remediation: { code: string; text: string },
  resolvedRunId?: string,
): InternalAuditRunInspectResult {
  return unavailableResult({
    selector,
    resolvedRunId,
    runStatus: "known",
    state: "unsupported",
    reasonCode: "identity_context_unavailable",
    missingEvidence: ["identity.context"],
    remediation: [remediation],
  });
}

function missingInspectionResult(
  selector: { runId: string } | { executionId: string },
): InternalAuditRunInspectResult {
  if ("executionId" in selector) {
    return unavailableResult({
      selector,
      runStatus: "unknown",
      state: "unknown",
      reasonCode: "execution_not_found",
      missingEvidence: ["identity.context"],
      remediation: [
        {
          code: "verify_execution_id",
          text: "Verify the exact execution id; absence of best-effort identity evidence is not proof that no run occurred.",
        },
      ],
    });
  }
  const runId = selector.runId;
  return unavailableResult({
    selector: { runId },
    runStatus: "unknown",
    state: "unknown",
    reasonCode: "run_not_found",
    missingEvidence: ["run.record", "identity.context"],
    remediation: [
      {
        code: "verify_run_id",
        text: "Verify the run id; absence of best-effort audit activity is not proof of no run.",
      },
    ],
  });
}

function inspectExactExecution(
  db: EngineConnection,
  params: Extract<ExecutionIdentityInspectionQuery, { executionId: string }>,
  schema: ExecutionIdentityInspectionSchemaFacts,
): InternalAuditRunInspectResult {
  const executionId = ensureBoundedExecutionIdentityRef(params.executionId, "execution id");
  const selector = { executionId };
  const contextResult = readExecutionIdentityContextByExecutionId(
    db,
    executionId,
    params.now,
    schema,
  );
  if (contextResult.status === "found") {
    return presentExecutionDecisionReceiptsInDatabase(db, {
      schema,
      context: contextResult.context,
      decisionCursor: params.decisionCursor,
      decisionLimit: params.decisionLimit,
      now: params.now,
    });
  }
  if (contextResult.status === "corrupt") {
    return unavailableResult({
      selector,
      resolvedRunId: contextResult.runId,
      runStatus: "known",
      state: "unknown",
      reasonCode: contextResult.reasonCode,
      missingEvidence: ["identity.context.valid"],
      remediation: [
        {
          code: "inspect_state_integrity",
          text: "Run openclaw doctor and inspect the shared state database before trusting this execution.",
        },
      ],
    });
  }
  if (contextResult.status === "expired") {
    return unavailableIdentityContext(
      selector,
      {
        code: "run_again_after_expiry",
        text: "This execution's identity context is outside the 30-day retention window; run the operation again to record a new context.",
      },
      contextResult.runId,
    );
  }
  return missingInspectionResult(selector);
}

function hasAnyRunContext(db: EngineConnection, runId: string): boolean {
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      db,
      executionIdentityDb(db)
        .selectFrom("execution_identity_contexts")
        .select("context_id")
        .where("run_id", "=", runId)
        .limit(1),
    ),
  );
}

function hasRetainedAuditRun(
  db: EngineConnection,
  runId: string,
  now: number,
  schema: ExecutionIdentityInspectionSchemaFacts,
): boolean {
  if (!schema.auditEvents) {
    return false;
  }
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      db,
      executionIdentityDb(db)
        .selectFrom("audit_events")
        .select("sequence")
        .where("run_id", "=", runId)
        .where("occurred_at", ">=", now - EXECUTION_IDENTITY_CONTEXT_RETENTION_MS)
        .where("kind", "!=", "message")
        .limit(1),
    ),
  );
}

function inspectRunSelector(
  db: EngineConnection,
  params: Extract<ExecutionIdentityInspectionQuery, { runId: string }>,
  schema: ExecutionIdentityInspectionSchemaFacts,
): InternalAuditRunInspectResult {
  const runId = ensureBoundedExecutionIdentityRef(params.runId, "run id");
  const now = params.now;
  const firstMatches = schema.executionIdentityContexts
    ? executeSqliteQuerySync(db, selectRowsByRunId(db, runId, now, 0, 2).selectAll()).rows
    : [];
  if (firstMatches.length === 1) {
    let context: ExecutionIdentityContextV1;
    try {
      context = parseExecutionIdentityRow(firstMatches[0]!);
    } catch {
      return unavailableResult({
        selector: { runId },
        runStatus: "known",
        state: "unknown",
        reasonCode: "identity_context_corrupt",
        missingEvidence: ["identity.context.valid"],
        remediation: [
          {
            code: "inspect_state_integrity",
            text: "Run openclaw doctor and inspect the shared state database before trusting this run.",
          },
        ],
      });
    }
    return presentExecutionDecisionReceiptsInDatabase(db, {
      schema,
      context,
      decisionCursor: params.decisionCursor,
      decisionLimit: params.decisionLimit,
      now: params.now,
    });
  }
  if (firstMatches.length > 1) {
    const offset = params.executionOffset ?? 0;
    const limit = params.executionLimit ?? 50;
    const page = executeSqliteQuerySync(
      db,
      selectRowsByRunId(db, runId, now, offset, limit + 1).select([
        "execution_id",
        "context_id",
        "created_at",
      ]),
    ).rows;
    const candidates = page.slice(0, limit).map((row) => ({
      executionId: row.execution_id,
      contextId: row.context_id,
      createdAt: normalizeSqliteNumber(row.created_at) ?? 0,
    }));
    return {
      schemaVersion: 1,
      run: { runId, status: "known" },
      identity: {
        state: "ambiguous",
        reasonCode: "execution_selection_required",
        candidates,
        missingEvidence: ["execution.selection"],
        remediation: [
          {
            code: "select_execution_id",
            text: "Select one candidate with openclaw audit --execution <id> --explain.",
          },
        ],
      },
      decisions: [],
      decisionDisplays: [],
      coverage: { state: "unknown", missingEvidence: ["execution.selection"] },
      ...(page.length > limit ? { nextExecutionCursor: String(offset + limit) } : {}),
    };
  }
  if (
    hasOperatorApprovalReceiptsForRunInDatabase(db, { runId, nowMs: now }) ||
    hasExecutionDecisionFactsForRunInDatabase(db, { runId, now })
  ) {
    return unavailableResult({
      selector: { runId },
      runStatus: "known",
      state: "unknown",
      reasonCode: "decision_context_link_missing",
      missingEvidence: ["identity.context", "decision.context_link"],
      remediation: [
        {
          code: "record_new_identity_context",
          text: "Confirm execution identity collection is enabled, then run and request the action again to record a linked context.",
        },
      ],
    });
  }
  if (schema.executionIdentityContexts && hasAnyRunContext(db, runId)) {
    return unavailableIdentityContext(
      { runId },
      {
        code: "run_again_after_expiry",
        text: "This run's retained identity contexts are outside the 30-day window; run the operation again to record a new execution.",
      },
    );
  }
  try {
    if (hasRetainedAuditRun(db, runId, now, schema)) {
      return unavailableIdentityContext(
        { runId },
        {
          code: "record_new_identity_context",
          text: "Confirm audit collection is enabled and the Gateway is current, then run the operation again to record a new execution context.",
        },
      );
    }
  } catch {
    return unavailableResult({
      selector: { runId },
      runStatus: "unknown",
      state: "unknown",
      reasonCode: "run_evidence_unreadable",
      missingEvidence: ["run.record", "identity.context"],
      remediation: [
        {
          code: "inspect_state_integrity",
          text: "Run openclaw doctor and retry the run inspection.",
        },
      ],
    });
  }
  return missingInspectionResult({ runId });
}

export function inspectExecutionIdentityRunInDatabase(
  db: EngineConnection,
  params: ExecutionIdentityInspectionQuery,
  schema: ExecutionIdentityInspectionSchemaFacts,
): InternalAuditRunInspectResult {
  return "executionId" in params
    ? inspectExactExecution(db, params, schema)
    : inspectRunSelector(db, params, schema);
}

export async function inspectExecutionIdentityRun(
  params: ExecutionIdentityInspectionParams,
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> & { now?: number } = {},
): Promise<InternalAuditRunInspectResult> {
  const input: ExecutionIdentityInspectionQuery = { ...params, now: options.now ?? Date.now() };
  if ("executionId" in input) {
    ensureBoundedExecutionIdentityRef(input.executionId, "execution id");
  } else {
    ensureBoundedExecutionIdentityRef(input.runId, "run id");
  }
  const reply = await executeExistingOpenClawStateRead(options, {
    type: "audit.run.inspect",
    input,
  });
  if (!reply) {
    return missingInspectionResult(input);
  }
  if (!reply.ok || reply.type !== "audit.run.inspect") {
    throw new Error("Unexpected audit run inspection result");
  }
  if (reply.result.status === "invalid-cursor") {
    throw new ExecutionDecisionCursorError(reply.result.message);
  }
  const inspection = reply.result.inspection;
  if (inspection.identity.state === "present") {
    freezeExecutionIdentityContext(inspection.identity.context);
  }
  return inspection;
}
