/**
 * Exponential backoff helpers for command-output polling. Session diagnostics
 * use this state to slow no-output polls while resetting promptly on output.
 */
import type { SessionState } from "../logging/diagnostic-session-state.js";

const BACKOFF_SCHEDULE_MS = [5000, 10000, 30000, 60000];

export function recordCommandPoll(
  state: SessionState,
  commandId: string,
  hasNewOutput: boolean,
): { emptyPolls: number; retryInMs: number } {
  const counts = (state.commandPollCounts ??= new Map());
  const emptyPolls = hasNewOutput ? 0 : (counts.get(commandId)?.count ?? 0) + 1;
  counts.set(commandId, { count: emptyPolls, lastPollAt: Date.now() });
  const step = Math.min(Math.max(emptyPolls - 1, 0), BACKOFF_SCHEDULE_MS.length - 1);
  return { emptyPolls, retryInMs: BACKOFF_SCHEDULE_MS[step] ?? 60000 };
}

export function resetCommandPollCount(state: SessionState, commandId: string): void {
  state.commandPollCounts?.delete(commandId);
}

export function pruneStaleCommandPollsCore(state: SessionState): void {
  if (!state.commandPollCounts) {
    return;
  }

  const now = Date.now();
  for (const [commandId, data] of state.commandPollCounts.entries()) {
    if (now - data.lastPollAt > 3600000) {
      state.commandPollCounts.delete(commandId);
    }
  }
}
