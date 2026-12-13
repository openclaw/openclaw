import { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isIntermediateAssistantTranscriptMessage } from "../agents/embedded-agent-runner/message-visibility.js";
import { stripContinuationSignal } from "../auto-reply/continuation/signal.js";
import { findTranscriptEventMatchingInDatabase } from "../config/sessions/session-transcript-match-read.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { defaultRuntime } from "../runtime.js";
import { isDeliveryMirrorAssistantMessage } from "../sessions/transcript-visible-record.js";
import { withOpenClawAgentDatabaseReadOnly } from "./openclaw-agent-db-readonly.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";

export const SUBAGENT_CLEANUP_LATE_BRACKET_CONFLICT_MARKER =
  "committed continuation delegate bracket requires custody";

/**
 * Stack of staged bracket runId sets per agent.db connection so nested savepoint
 * transactions merge into their parent on success and never wipe the outer
 * transaction's staged IDs on savepoint release.
 */
const stagedLateBracketFramesByAgentDb = new WeakMap<object, Array<Set<string>>>();

function assistantMessageHasDelegateBracket(message: Record<string, unknown>): boolean {
  if (typeof message.text === "string") {
    return stripContinuationSignal(message.text).signal?.kind === "delegate";
  }
  if (typeof message.content === "string") {
    return stripContinuationSignal(message.content).signal?.kind === "delegate";
  }
  if (!Array.isArray(message.content)) {
    return false;
  }
  return message.content.some(
    (block) =>
      isRecord(block) &&
      block.type === "text" &&
      typeof block.text === "string" &&
      stripContinuationSignal(block.text).signal?.kind === "delegate",
  );
}

export function extractLateSubagentBracketRunId(event: unknown): string | undefined {
  if (!isRecord(event) || event.type !== "message" || !isRecord(event.message)) {
    return undefined;
  }
  const message = event.message;
  if (
    message.role !== "assistant" ||
    isDeliveryMirrorAssistantMessage(message) ||
    message.endTurn === false ||
    isIntermediateAssistantTranscriptMessage(message)
  ) {
    return undefined;
  }
  const openclawMeta = message["__openclaw"];
  const rawRunId = isRecord(openclawMeta) ? openclawMeta.runId : undefined;
  const runId = typeof rawRunId === "string" && rawRunId.trim() ? rawRunId.trim() : undefined;
  if (!runId || !assistantMessageHasDelegateBracket(message)) {
    return undefined;
  }
  return runId;
}

function isSubagentRunCleanupCompletedInStateDb(
  stateDb: ReturnType<typeof openOpenClawStateDatabase>["db"],
  runId: string,
): boolean {
  const row: unknown = stateDb
    .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
    .get(runId);
  if (row === undefined) {
    return false;
  }
  if (!isRecord(row) || typeof row.payload_json !== "string") {
    throw new Error(`Unreadable subagent_runs payload for run ${runId}`);
  }
  const parsed: unknown = JSON.parse(row.payload_json);
  if (!isRecord(parsed)) {
    throw new Error(`Invalid subagent_runs payload_json for run ${runId}`);
  }
  return (
    typeof parsed.cleanupCompletedAt === "number" ||
    (isRecord(parsed.parentCompletion) &&
      typeof parsed.parentCompletion.cleanupCompletedAt === "number")
  );
}

export function enterLateSubagentBracketTransactionFrame(agentDb: DatabaseSync | object): void {
  let stack = stagedLateBracketFramesByAgentDb.get(agentDb);
  if (!stack) {
    stack = [];
    stagedLateBracketFramesByAgentDb.set(agentDb, stack);
  }
  stack.push(new Set<string>());
}

export function exitLateSubagentBracketTransactionFrame(
  agentDb: DatabaseSync | object,
  committed: boolean,
): void {
  const stack = stagedLateBracketFramesByAgentDb.get(agentDb);
  if (!stack || stack.length === 0) {
    return;
  }
  const frame = stack.pop()!;
  if (committed && stack.length > 0 && frame.size > 0) {
    const parent = stack[stack.length - 1]!;
    for (const runId of frame) {
      parent.add(runId);
    }
  }
  if (stack.length === 0) {
    stagedLateBracketFramesByAgentDb.delete(agentDb);
  }
}

export function stageLateSubagentBracketRunIdsForAgentDb(
  agentDb: DatabaseSync | object,
  rawRunIds: Iterable<string>,
): void {
  let stack = stagedLateBracketFramesByAgentDb.get(agentDb);
  for (const runId of rawRunIds) {
    if (!stack) {
      stack = [new Set<string>()];
      stagedLateBracketFramesByAgentDb.set(agentDb, stack);
    }
    if (stack.length === 0) {
      stack.push(new Set<string>());
    }
    stack[stack.length - 1]!.add(runId);
  }
}

/**
 * Shared cross-process fence using state.db's IMMEDIATE write lock.
 * Fixed lock order: agent.db write lock (if any) -> state.db BEGIN IMMEDIATE.
 * Cleanup only acquires state.db BEGIN IMMEDIATE, so lock order is acyclic.
 * Missing subagent_runs schema or an unusable snapshot ALWAYS refuses (never reads as empty).
 */
export function withLateSubagentBracketRunIdsStateFence<T>(
  rawRunIds: Iterable<string>,
  run: () => T,
  onBeforeThrow?: () => void,
): T {
  const runIds = new Set<string>(rawRunIds);
  if (runIds.size === 0) {
    return run();
  }
  let stateHandle: ReturnType<typeof openOpenClawStateDatabase>;
  try {
    stateHandle = openOpenClawStateDatabase();
  } catch (err) {
    onBeforeThrow?.();
    const msg = String(err);
    defaultRuntime.log(`[warn] Failed to open state DB for subagent_runs check: ${msg}`);
    throw new Error(`Cannot verify subagent_runs cleanup state: ${msg}`, { cause: err });
  }
  const runChecksOn = (db: ReturnType<typeof openOpenClawStateDatabase>["db"]): T => {
    for (const runId of runIds) {
      let completed: boolean;
      try {
        completed = isSubagentRunCleanupCompletedInStateDb(db, runId);
      } catch (err) {
        onBeforeThrow?.();
        const msg = String(err);
        defaultRuntime.log(
          `[warn] Failed to check subagent_runs cleanup state for ${runId}: ${msg}`,
        );
        throw new Error(
          `Cannot verify subagent_runs cleanup state for subagent run ${runId}: ${msg}`,
          { cause: err },
        );
      }
      if (completed) {
        onBeforeThrow?.();
        defaultRuntime.log(
          `[warn] Refusing late continuation delegate bracket append to completed subagent run ${runId}`,
        );
        throw new Error(
          `Cannot append continuation delegate bracket to completed subagent run ${runId}`,
        );
      }
    }
    return run();
  };
  // If the shared state.db handle already has an open transaction (e.g. a BEGIN DEFERRED
  // read snapshot), open a fresh short-lived connection so we ALWAYS acquire a real
  // BEGIN IMMEDIATE write lock and read the freshest committed snapshot.
  if (stateHandle.db.isTransaction) {
    const fenceDb = new DatabaseSync(stateHandle.path, { timeout: 5_000 });
    try {
      return runSqliteImmediateTransactionSync(fenceDb, () => runChecksOn(fenceDb));
    } finally {
      fenceDb.close();
    }
  }
  return runSqliteImmediateTransactionSync(stateHandle.db, () => runChecksOn(stateHandle.db));
}

export function withLateSubagentBracketStateFence<T>(events: readonly unknown[], run: () => T): T {
  const runIds = new Set<string>();
  for (const event of events) {
    const runId = extractLateSubagentBracketRunId(event);
    if (runId) {
      runIds.add(runId);
    }
  }
  return withLateSubagentBracketRunIdsStateFence(runIds, run);
}

/**
 * Wraps an OUTERMOST agent.db COMMIT/ROLLBACK with the shared state.db IMMEDIATE fence
 * when any raw continuation delegate bracket was staged during this outer transaction
 * (including across nested savepoints). On a fence refusal, rolls back agent.db BEFORE
 * releasing state.db's write lock so cleanup cannot commit ahead of the agent ROLLBACK.
 */
export function withStagedLateSubagentBracketCommitFence(
  agentDb: DatabaseSync | object,
  commit: () => void,
): void {
  const stack = stagedLateBracketFramesByAgentDb.get(agentDb);
  if (!stack || stack.length === 0) {
    commit();
    return;
  }
  const staged = new Set<string>();
  for (const frame of stack) {
    for (const runId of frame) {
      staged.add(runId);
    }
  }
  if (staged.size === 0) {
    commit();
    return;
  }
  const rollbackAgentUnderFence = () => {
    if (
      "isOpen" in agentDb &&
      "isTransaction" in agentDb &&
      "exec" in agentDb &&
      agentDb.isOpen &&
      agentDb.isTransaction &&
      typeof agentDb.exec === "function"
    ) {
      try {
        agentDb.exec("ROLLBACK");
      } catch {
        // Outer transaction abort will clean up if rollback fails.
      }
    }
  };
  withLateSubagentBracketRunIdsStateFence(staged, commit, rollbackAgentUnderFence);
}

/**
 * Called INSIDE state.db's BEGIN IMMEDIATE transaction before committing a subagent_runs
 * row that publishes cleanupCompletedAt. Performs a deadlock-free WAL read on agent.db;
 * if an eligible raw continuation delegate bracket was committed before this state.db lock,
 * throws so cleanupCompletedAt is never published without custody.
 */
export function assertNoCommittedLateBracketBeforeCleanupPublish(
  stateDb: ReturnType<typeof openOpenClawStateDatabase>["db"],
  row: {
    run_id: string;
    child_session_key: string;
    payload_json: string;
  },
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json);
  } catch {
    return;
  }
  if (!isRecord(parsed)) {
    return;
  }
  const target =
    isRecord(parsed.parentCompletion) && parsed.parentCompletion.completionTarget === "parent"
      ? parsed.parentCompletion
      : parsed;
  if (
    typeof target.cleanupCompletedAt !== "number" ||
    typeof target.continuationBracketResolvedAt === "number" ||
    target.continuationElectionPending === true
  ) {
    return;
  }
  // Only guard transitions that NEWLY publish cleanupCompletedAt (not metadata updates
  // like continuationLateBracketScanAt on an already-cleaned legacy/held row).
  try {
    const existing: unknown = stateDb
      .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
      .get(row.run_id);
    if (isRecord(existing) && typeof existing.payload_json === "string") {
      const prev: unknown = JSON.parse(existing.payload_json);
      if (isRecord(prev)) {
        const prevTarget =
          isRecord(prev.parentCompletion) && prev.parentCompletion.completionTarget === "parent"
            ? prev.parentCompletion
            : prev;
        if (typeof prevTarget.cleanupCompletedAt === "number") {
          return;
        }
      }
    }
  } catch {
    // Fall through to authoritative check if existing row cannot be read.
  }
  const execution = isRecord(target.execution) ? target.execution : undefined;
  const outcome = execution && isRecord(execution.outcome) ? execution.outcome : undefined;
  if (outcome?.status !== "ok") {
    return;
  }
  const transcriptTarget =
    execution && isRecord(execution.transcriptTarget) ? execution.transcriptTarget : undefined;
  const childIdentity = isRecord(target.childSessionIdentity)
    ? target.childSessionIdentity
    : undefined;
  const agentId =
    (typeof transcriptTarget?.agentId === "string" && transcriptTarget.agentId.trim()) ||
    (typeof target.childAgentId === "string" && target.childAgentId.trim()) ||
    parseAgentSessionKey(row.child_session_key)?.agentId;
  if (!agentId) {
    return;
  }
  const storePath =
    typeof transcriptTarget?.storePath === "string" && transcriptTarget.storePath.trim()
      ? transcriptTarget.storePath.trim()
      : undefined;
  const explicitSessionId =
    (typeof transcriptTarget?.sessionId === "string" && transcriptTarget.sessionId.trim()) ||
    (typeof childIdentity?.sessionId === "string" && childIdentity.sessionId.trim()) ||
    undefined;
  const read = withOpenClawAgentDatabaseReadOnly(
    (database) => {
      let sessionId = explicitSessionId;
      if (!sessionId) {
        const entryRow: unknown = database.db
          .prepare("SELECT session_id FROM session_entries WHERE session_key = ? LIMIT 1")
          .get(row.child_session_key);
        if (isRecord(entryRow) && typeof entryRow.session_id === "string") {
          sessionId = entryRow.session_id;
        }
      }
      if (!sessionId) {
        return false;
      }
      const found = findTranscriptEventMatchingInDatabase(database, {
        target: {
          agentId,
          sessionKey: row.child_session_key,
          sessionId,
          databaseAgentId: agentId,
        },
        match: { kind: "earliest-raw-bracket", runId: row.run_id },
      });
      return Boolean(found?.event);
    },
    { agentId, ...(storePath ? { storePath } : {}) },
  );
  if (read.found && read.value) {
    throw new Error(
      `Cannot publish subagent cleanupCompletedAt: ${SUBAGENT_CLEANUP_LATE_BRACKET_CONFLICT_MARKER} for run ${row.run_id}`,
    );
  }
}
