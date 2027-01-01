import type { SubagentRunRecord } from "./subagent-registry.types.js";

export function hasRequesterTurn(
  entry: Pick<SubagentRunRecord, "requesterTurnRunId">,
  runId: string,
): boolean {
  return entry.requesterTurnRunId === runId;
}

export function isSubagentPausedByYield<T extends Pick<SubagentRunRecord, "pauseReason">>(
  entry: T | null | undefined,
): entry is T & { pauseReason: "sessions_yield" } {
  return entry?.pauseReason === "sessions_yield";
}

export function hasPendingRequesterTurnResult(
  entry: Pick<SubagentRunRecord, "requesterTurnRunId" | "expectsCompletionMessage">,
): boolean {
  return Boolean(entry.requesterTurnRunId) && entry.expectsCompletionMessage === true;
}

export function hasRequesterTurnYielded(
  entry: Pick<SubagentRunRecord, "requesterTurnYielded">,
): boolean {
  return entry.requesterTurnYielded === true;
}
