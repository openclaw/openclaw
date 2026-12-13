import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isIntermediateAssistantTranscriptMessage } from "../agents/embedded-agent-runner/message-visibility.js";
import { stripContinuationSignal } from "../auto-reply/continuation/signal.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { defaultRuntime } from "../runtime.js";
import { isDeliveryMirrorAssistantMessage } from "../sessions/transcript-visible-record.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";

const stagedLateBracketRunIdsByAgentDb = new WeakMap<object, Set<string>>();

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
  if (!isRecord(row) || typeof row.payload_json !== "string") {
    return false;
  }
  const parsed: unknown = JSON.parse(row.payload_json);
  if (!isRecord(parsed)) {
    return false;
  }
  return (
    typeof parsed.cleanupCompletedAt === "number" ||
    (isRecord(parsed.parentCompletion) &&
      typeof parsed.parentCompletion.cleanupCompletedAt === "number")
  );
}

export function stageLateSubagentBracketRunIdsForAgentDb(
  agentDb: DatabaseSync | object,
  rawRunIds: Iterable<string>,
): void {
  let set = stagedLateBracketRunIdsByAgentDb.get(agentDb);
  for (const runId of rawRunIds) {
    if (!set) {
      set = new Set<string>();
      stagedLateBracketRunIdsByAgentDb.set(agentDb, set);
    }
    set.add(runId);
  }
}

export function clearStagedLateSubagentBracketRunIds(agentDb: DatabaseSync | object): void {
  stagedLateBracketRunIdsByAgentDb.delete(agentDb);
}

/**
 * Shared cross-process fence using state.db's IMMEDIATE write lock.
 * Fixed lock order: agent.db write lock (if any) -> state.db BEGIN IMMEDIATE.
 * Cleanup only acquires state.db BEGIN IMMEDIATE, so lock order is acyclic.
 */
export function withLateSubagentBracketRunIdsStateFence<T>(
  rawRunIds: Iterable<string>,
  run: () => T,
): T {
  const runIds = new Set<string>(rawRunIds);
  if (runIds.size === 0) {
    return run();
  }
  let stateDb: ReturnType<typeof openOpenClawStateDatabase>["db"];
  try {
    stateDb = openOpenClawStateDatabase().db;
  } catch (err) {
    const msg = String(err);
    if (msg.includes("no such table") || msg.includes("not open")) {
      return run();
    }
    defaultRuntime.log(`[warn] Failed to open state DB for subagent_runs check: ${msg}`);
    throw err;
  }
  const checkAndRun = (): T => {
    for (const runId of runIds) {
      let completed: boolean;
      try {
        completed = isSubagentRunCleanupCompletedInStateDb(stateDb, runId);
      } catch (err) {
        const msg = String(err);
        if (msg.includes("no such table") || msg.includes("not open")) {
          return run();
        }
        defaultRuntime.log(
          `[warn] Failed to check subagent_runs cleanup state for ${runId}: ${msg}`,
        );
        throw err;
      }
      if (completed) {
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
  if (stateDb.isTransaction) {
    return checkAndRun();
  }
  return runSqliteImmediateTransactionSync(stateDb, checkAndRun);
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
 * Wraps an outer agent.db COMMIT with the shared state.db IMMEDIATE fence when
 * any raw continuation delegate bracket was staged during this agent transaction.
 */
export function withStagedLateSubagentBracketCommitFence(
  agentDb: DatabaseSync | object,
  commit: () => void,
): void {
  const staged = stagedLateBracketRunIdsByAgentDb.get(agentDb);
  if (!staged || staged.size === 0) {
    commit();
    return;
  }
  stagedLateBracketRunIdsByAgentDb.delete(agentDb);
  withLateSubagentBracketRunIdsStateFence(staged, commit);
}
