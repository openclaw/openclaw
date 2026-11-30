import type { SubagentRunRecord } from "./subagent-registry.types.js";

/** Recorded turn affinity; live custody and cancellation authority are separate decisions. */
export function hasRequesterTurn(
  entry: Pick<SubagentRunRecord, "requesterTurnRunId">,
  runId: string,
): boolean {
  return entry.requesterTurnRunId === runId;
}

/** The run paused on `sessions_yield`, waiting for a continuation message. */
export function isSubagentPausedByYield<T extends Pick<SubagentRunRecord, "pauseReason">>(
  entry: T | null | undefined,
): entry is T & { pauseReason: "sessions_yield" } {
  return entry?.pauseReason === "sessions_yield";
}

/** The run's CLI turn hit a rate limit and one automatic resume is recorded for its session. */
export function isSubagentPausedOnRateLimit<T extends Pick<SubagentRunRecord, "pauseReason">>(
  entry: T | null | undefined,
): entry is T & { pauseReason: "rate_limit_resume" } {
  return entry?.pauseReason === "rate_limit_resume";
}

/**
 * Recorded pause of either kind. Both keep the parent's completion pending and gate the
 * announce; only the yield pause is resumable by an explicit parent task-resume.
 */
export function isSubagentPaused<T extends Pick<SubagentRunRecord, "pauseReason">>(
  entry: T | null | undefined,
): entry is T & { pauseReason: "sessions_yield" | "rate_limit_resume" } {
  return isSubagentPausedByYield(entry) || isSubagentPausedOnRateLimit(entry);
}

/** Collectors can retain a turn binding without owing it a completion. */
export function hasPendingRequesterTurnResult(
  entry: Pick<SubagentRunRecord, "requesterTurnRunId" | "expectsCompletionMessage">,
): boolean {
  return Boolean(entry.requesterTurnRunId) && entry.expectsCompletionMessage === true;
}

/** The spawning turn recorded yield intent; its later wake has its own cohort identity. */
export function hasRequesterTurnYielded(
  entry: Pick<SubagentRunRecord, "requesterTurnYielded">,
): boolean {
  return entry.requesterTurnYielded === true;
}
