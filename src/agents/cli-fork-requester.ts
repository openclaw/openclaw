import type { OpeningCliFork } from "../config/sessions/cli-session-binding.js";
import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.types.js";
import type { SessionEntryReadSource } from "../config/sessions/session-entry-read-source.types.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { LruCache } from "../infra/lru-cache.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { OperationalRunInstanceRef } from "./operational-run-instance.js";

const CLAUDE_CLI = "claude-cli";

export type CliForkImageSource = { entryId: string; slot: number; url: string };

type CliForkOpening = {
  opening?: OpeningCliFork;
  freshImages?: readonly CliForkImageSource[];
};

export const openingCliForks = resolveGlobalSingleton(
  Symbol.for("openclaw.openingCliForks"),
  () => new WeakMap<OperationalRunInstanceRef, CliForkOpening>(),
);

export type LiveCliForkRequester = CliForkOpening & { runId: string };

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
  const opening = requester?.run && openingCliForks.get(requester.run);
  if (
    target.readSource &&
    requester?.run &&
    (child.cliSessionBindings?.[CLAUDE_CLI]?.forkNextResume || opening?.freshImages?.length)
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
      ...opening,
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
