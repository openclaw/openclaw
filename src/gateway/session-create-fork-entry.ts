import { cliBackendSupportsSessionFork } from "../agents/cli-backends.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions.js";
import { forkCliHistoryBoundary } from "../config/sessions/cli-history-boundary.js";
import { forkCliSessionBindings } from "../config/sessions/cli-session-binding.js";
import { buildSessionForkSource } from "../config/sessions/session-entry-lineage.js";

export function buildForkedGatewaySessionEntry(
  entry: SessionEntry,
  fork: { sessionId: string; sessionFile: string },
  parent: { sessionKey: string; entry: SessionEntry },
  previousEntry?: SessionEntry,
): SessionEntry {
  return {
    ...entry,
    resumeAfterRestart: undefined,
    sessionId: fork.sessionId,
    lifecycleRunId: undefined,
    lastRunId: undefined,
    // Write-once: an existing fork keeps its recorded source and room.
    forkSource: previousEntry?.forkSource ?? buildSessionForkSource(parent),
    ...(previousEntry?.sessionId && previousEntry.sessionId !== fork.sessionId
      ? { previousSessionId: previousEntry.sessionId }
      : {}),
    totalTokens: undefined,
    totalTokensFresh: false,
    totalTokensVersion: undefined,
    cliSessionBindings: forkCliSessionBindings(
      parent.entry,
      cliBackendSupportsSessionFork,
      fork.sessionId,
    ),
    cliHistoryBoundary: forkCliHistoryBoundary(parent.entry, fork.sessionId),
    cliSessionIds: undefined,
    claudeCliSessionId: undefined,
  };
}
