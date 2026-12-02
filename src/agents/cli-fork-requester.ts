import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.types.js";
import type { SessionEntryReadSource } from "../config/sessions/session-entry-read-source.types.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { LruCache } from "../infra/lru-cache.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

// A fork may start after its parent settles. Keep only IDs and bound abandoned forks.
const requesters = resolveGlobalSingleton(
  Symbol.for("openclaw.liveCliForkRequesters"),
  () => new LruCache<{ userEntryId: string; runId: string }>(1024),
  (cache) => cache.clear(),
);

function forkKey(target: SessionTranscriptRuntimeTarget): string {
  return JSON.stringify([target.storePath, target.agentId, target.sessionKey, target.sessionId]);
}

export function rememberCliForkRequester(
  target: { agentId: string; canonicalKey: string; readSource?: SessionEntryReadSource },
  child: Pick<SessionEntry, "sessionId" | "cliSessionBindings">,
  requester: { userEntryId: string; runId?: string } | undefined,
): void {
  if (
    target.readSource &&
    requester?.runId &&
    child.cliSessionBindings?.["claude-cli"]?.forkNextResume
  ) {
    // Replay uses the selected database. Its configured sessions.json address can also move.
    const key = forkKey({
      agentId: target.agentId,
      sessionKey: target.canonicalKey,
      sessionId: child.sessionId,
      storePath: target.readSource.path,
    });
    requesters.set(key, { userEntryId: requester.userEntryId, runId: requester.runId });
  }
}

export function forgetLiveCliForkRequester(target: SessionTranscriptRuntimeTarget): void {
  requesters.delete(forkKey(target));
}

export function readLiveCliForkRequesterRunId(
  target: SessionTranscriptRuntimeTarget,
  userEntryId: string,
): string | undefined {
  const requester = requesters.peek(forkKey(target));
  return requester?.userEntryId === userEntryId ? requester.runId : undefined;
}
