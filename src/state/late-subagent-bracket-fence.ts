import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isIntermediateAssistantTranscriptMessage } from "../agents/embedded-agent-runner/message-visibility.js";
import { stripContinuationSignal } from "../auto-reply/continuation/signal.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isMirroredAssistantTranscriptMessage } from "../sessions/transcript-delivery-mirror.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";

const log = createSubsystemLogger("state/late-subagent-bracket");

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
    isMirroredAssistantTranscriptMessage(message) ||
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
    log.warn(`Failed to open state DB for subagent_runs check: ${msg}`);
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
        log.warn(`Failed to check subagent_runs cleanup state for ${runId}: ${msg}`);
        throw new Error(
          `Cannot verify subagent_runs cleanup state for subagent run ${runId}: ${msg}`,
          { cause: err },
        );
      }
      if (completed) {
        onBeforeThrow?.();
        log.warn(
          `Refusing late continuation delegate bracket append to completed subagent run ${runId}`,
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
    const fenceDb = openNodeSqliteDatabase(stateHandle.path, { timeout: 5_000 });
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
        // If ROLLBACK itself throws, close/discard the handle BEFORE releasing state.db's
        // write lock so no contender can commit while the agent transaction is still open.
        if ("close" in agentDb && typeof agentDb.close === "function") {
          try {
            agentDb.close();
          } catch {
            // Best-effort close; SQLite aborts any open transaction once closed.
          }
        }
      }
    }
  };
  withLateSubagentBracketRunIdsStateFence(staged, commit, rollbackAgentUnderFence);
}
