import { cliBackendSupportsSessionFork } from "../agents/cli-backends.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions.js";
import { forkCliHistoryBoundary } from "../config/sessions/cli-history-boundary.js";
import { forkCliSessionBindings } from "../config/sessions/cli-session-binding.js";
import { resolveForkConversationScope } from "../sessions/session-conversation-scope.js";

export function buildForkedGatewaySessionEntry(
  entry: SessionEntry,
  fork: { sessionId: string; sessionFile: string },
  parent: { sessionKey: string; entry: SessionEntry },
  previousEntry?: SessionEntry,
): SessionEntry {
  const conversationScope = resolveForkConversationScope(
    parent.sessionKey,
    parent.entry.forkSource?.conversationScope,
  );
  return {
    ...entry,
    resumeAfterRestart: undefined,
    sessionId: fork.sessionId,
    lifecycleRunId: undefined,
    lastRunId: undefined,
    // Write-once: an existing fork keeps its recorded source and room.
    forkSource: previousEntry?.forkSource ?? {
      sessionKey: parent.sessionKey,
      sessionId: parent.entry.sessionId,
      ...(conversationScope ? { conversationScope } : {}),
    },
    ...(previousEntry?.sessionId && previousEntry.sessionId !== fork.sessionId
      ? { previousSessionId: previousEntry.sessionId }
      : {}),
    totalTokens: undefined,
    totalTokensFresh: false,
    totalTokensVersion: undefined,
    cliSessionBindings: forkCliSessionBindings(parent.entry, cliBackendSupportsSessionFork),
    cliHistoryBoundary: forkCliHistoryBoundary(parent.entry, fork.sessionId),
    cliSessionIds: undefined,
    claudeCliSessionId: undefined,
  };
}
