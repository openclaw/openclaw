import { randomUUID } from "node:crypto";
import { clearAllCliSessions } from "./cli-session-binding.js";
import { SESSION_RUN_USAGE_CLEAR_PATCH } from "./session-entry-projection.js";
import type { InternalSessionEntry } from "./types.js";

export function projectManuallyCompactedSessionEntry(
  previous: InternalSessionEntry,
  nowMs?: number,
): InternalSessionEntry {
  const next = structuredClone(previous);
  delete next.contextBudgetStatus;
  Object.assign(next, SESSION_RUN_USAGE_CLEAR_PATCH);
  delete next.totalTokens;
  delete next.totalTokensFresh;
  delete next.totalTokensVersion;
  clearAllCliSessions(next);
  next.transcriptTrimRevision = randomUUID();
  next.updatedAt = nowMs ?? Date.now();
  return next;
}
