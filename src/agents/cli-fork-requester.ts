import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.types.js";
import type { SessionEntryReadSource } from "../config/sessions/session-entry-read-source.types.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { LruCache } from "../infra/lru-cache.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { OperationalRunInstanceRef } from "./operational-run-instance.js";

const CLAUDE_CLI = "claude-cli";

export type CliForkReplay = {
  checkpointSessionId: string;
  checkpointId: string;
  userEntryIds: ReadonlySet<string>;
};

type OpeningFork = CliForkReplay & { sourceSessionId: string; successorSessionId?: string };
export const openingCliForks = resolveGlobalSingleton(
  Symbol.for("openclaw.openingCliForks"),
  () => new WeakMap<OperationalRunInstanceRef, OpeningFork>(),
);

export type LiveCliForkRequester = { runId: string; opening?: OpeningFork };

// A fork may start after its parent settles. Keep only IDs and bound abandoned forks.
const requesters = resolveGlobalSingleton(
  Symbol.for("openclaw.liveCliForkRequesters"),
  () => new LruCache<LiveCliForkRequester & { userEntryId: string }>(1024),
  (cache) => cache.clear(),
);

function forkKey(target: SessionTranscriptRuntimeTarget, provider: string): string {
  return JSON.stringify([
    target.storePath,
    target.agentId,
    target.sessionKey,
    target.sessionId,
    provider,
  ]);
}

export function rememberCliForkRequester(
  target: { agentId: string; canonicalKey: string; readSource?: SessionEntryReadSource },
  child: Pick<SessionEntry, "sessionId" | "cliSessionBindings">,
  requester: { userEntryId: string; run?: OperationalRunInstanceRef } | undefined,
): void {
  if (
    target.readSource &&
    requester?.run &&
    child.cliSessionBindings?.[CLAUDE_CLI]?.forkNextResume
  ) {
    // Replay uses the selected database. Its configured sessions.json address can also move.
    const key = forkKey(
      {
        agentId: target.agentId,
        sessionKey: target.canonicalKey,
        sessionId: child.sessionId,
        storePath: target.readSource.path,
      },
      CLAUDE_CLI,
    );
    requesters.set(key, {
      userEntryId: requester.userEntryId,
      runId: requester.run.runId,
      opening: openingCliForks.get(requester.run),
    });
  }
}

export function forgetLiveCliForkRequester(
  target: SessionTranscriptRuntimeTarget,
  provider: string,
): void {
  requesters.delete(forkKey(target, provider));
}

export function readLiveCliForkRequester(
  target: SessionTranscriptRuntimeTarget,
  provider: string,
  userEntryId: string,
): LiveCliForkRequester | undefined {
  const requester = requesters.peek(forkKey(target, provider));
  return requester?.userEntryId === userEntryId ? requester : undefined;
}
