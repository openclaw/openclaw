import { cliBackendSupportsSessionFork } from "../agents/cli-backends.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions.js";
import { forkCliHistoryBoundary } from "../config/sessions/cli-history-boundary.js";
import { forkCliSessionBindings } from "../config/sessions/cli-session-binding.js";
import { resolvePinnedAntigravityModel } from "../config/sessions/session-antigravity-full-access-write.js";

export function buildForkedGatewaySessionEntry(
  entry: SessionEntry,
  fork: { sessionId: string; sessionFile: string },
  parent: { sessionKey: string; entry: SessionEntry },
  previousEntry?: SessionEntry,
): SessionEntry {
  return {
    ...entry,
    antigravityFullAccessModel: undefined,
    ...(entry.permissionMode === "full" && resolvePinnedAntigravityModel(entry)
      ? { permissionMode: "guarded" }
      : {}),
    resumeAfterRestart: undefined,
    sessionId: fork.sessionId,
    lifecycleRunId: undefined,
    lastRunId: undefined,
    forkSource: previousEntry?.forkSource ?? {
      sessionKey: parent.sessionKey,
      sessionId: parent.entry.sessionId,
    },
    ...(previousEntry?.sessionId && previousEntry.sessionId !== fork.sessionId
      ? { previousSessionId: previousEntry.sessionId }
      : {}),
    totalTokens: undefined,
    totalTokensFresh: false,
    totalTokensVersion: undefined,
    // Native CLI backends keep their own context; branch it alongside the transcript.
    // Legacy ids are dropped too, so a reused target cannot resume an unrelated session.
    cliSessionBindings: forkCliSessionBindings(parent.entry, cliBackendSupportsSessionFork),
    cliHistoryBoundary: forkCliHistoryBoundary(parent.entry, fork.sessionId),
    cliSessionIds: undefined,
    claudeCliSessionId: undefined,
  };
}
