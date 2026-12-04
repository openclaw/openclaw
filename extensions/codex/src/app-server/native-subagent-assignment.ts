import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isJsonObject, type JsonObject } from "./protocol.js";

export type NativeSubagentAssignment = {
  runId: string;
  childThreadId: string;
  nativeTurnId: string | undefined;
};

const CODEX_NATIVE_SUBAGENT_RUN_ID_PREFIX = "codex-thread:";
const TURN_SEPARATOR = ":turn:";

/** Initial assignments use the thread locator; follow-ups belong to a native turn. */
export function codexNativeSubagentRunId(threadId: string, turnId?: string): string {
  return `${CODEX_NATIVE_SUBAGENT_RUN_ID_PREFIX}${threadId.trim()}${turnId ? `${TURN_SEPARATOR}${turnId}` : ""}`;
}

export function readCodexNativeSubagentRunId(
  runId: string | undefined,
): { threadId: string; turnId?: string } | undefined {
  if (!runId?.startsWith(CODEX_NATIVE_SUBAGENT_RUN_ID_PREFIX)) {
    return undefined;
  }
  const value = runId.slice(CODEX_NATIVE_SUBAGENT_RUN_ID_PREFIX.length);
  const separator = value.indexOf(TURN_SEPARATOR);
  const threadId = separator < 0 ? value : value.slice(0, separator);
  if (!threadId.trim()) {
    return undefined;
  }
  return separator < 0
    ? { threadId }
    : { threadId, turnId: value.slice(separator + TURN_SEPARATOR.length) };
}

// The locator names the assignment at admission. Its observed native turn can
// arrive later or advance on resume without changing which assignment owns it.
type AssignmentLocator = Pick<NativeSubagentAssignment, "runId" | "childThreadId">;

export function matchesNativeAssignment(
  assignment: AssignmentLocator,
  threadId: string,
  submissionId?: string,
): boolean {
  const origin = readCodexNativeSubagentRunId(assignment.runId);
  return (
    assignment.childThreadId === threadId &&
    origin?.threadId === threadId &&
    origin.turnId === submissionId
  );
}

export function sameNativeAssignment(left: AssignmentLocator, right: AssignmentLocator): boolean {
  const origin = readCodexNativeSubagentRunId(left.runId);
  return (
    origin?.threadId === left.childThreadId &&
    matchesNativeAssignment(right, origin.threadId, origin.turnId)
  );
}

export function readNativeSubagentThreadIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    : [];
}

export function readThreadParentThreadId(
  thread: Record<string, unknown> | undefined,
): string | undefined {
  return (
    readString(thread, "parentThreadId")?.trim() ??
    readString(readThreadSpawnSource(thread), "parent_thread_id")?.trim()
  );
}

export function readThreadSpawnSource(
  thread: Record<string, unknown> | undefined,
): JsonObject | undefined {
  const source = isJsonObject(thread?.source) ? thread.source : undefined;
  const subAgent = isJsonObject(source?.subAgent) ? source.subAgent : undefined;
  return isJsonObject(subAgent?.thread_spawn) ? subAgent.thread_spawn : undefined;
}

export function normalizeIdentifier(value: string | undefined): string | undefined {
  return value?.replace(/[^a-z0-9]/giu, "").toLowerCase();
}

/** A follow-up belongs after the recorded terminal predecessor in native history. */
export function findCodexNativeSuccessorTurn<T extends Record<string, unknown>>(
  turns: readonly T[],
  predecessorId: string | undefined,
  targetId: string | undefined,
): T | undefined {
  const predecessor = turns.findIndex((turn) => readString(turn, "id") === predecessorId);
  const target = turns.findIndex((turn) => readString(turn, "id") === targetId);
  return predecessor >= 0 &&
    target > predecessor &&
    ["completed", "failed"].includes(readString(turns[predecessor], "status") ?? "")
    ? turns[target]
    : undefined;
}
