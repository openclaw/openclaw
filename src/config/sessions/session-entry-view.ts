import type { SessionEntry } from "./types.js";

/** Serialize an exact detached row precondition for a session mutation RPC. */
export function sessionEntryViewPrecondition(
  entry: Pick<SessionEntry, "sessionId" | "lifecycleRevision">,
) {
  return {
    expectedSessionId: entry.sessionId,
    expectedLifecycleRevision: entry.lifecycleRevision ?? null,
  };
}
