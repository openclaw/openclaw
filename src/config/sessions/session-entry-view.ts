import type { InternalSessionEntry as SessionEntry } from "./types.js";

export function sessionEntryViewPrecondition(
  entry: Pick<SessionEntry, "sessionId" | "lifecycleRevision">,
) {
  return {
    expectedSessionId: entry.sessionId,
    expectedLifecycleRevision: entry.lifecycleRevision ?? null,
  };
}

function sessionEntryMatchesSelectedTranscript(
  entry: Pick<SessionEntry, "sessionId"> & { archived?: boolean },
  selected: { sessionId?: string },
): boolean {
  return (
    Boolean(selected.sessionId) &&
    entry.sessionId === selected.sessionId &&
    entry.archived === false
  );
}

export function sessionEntryMatchesScopedAccess(
  entry: Pick<SessionEntry, "sessionId"> & { archived?: boolean },
  access: { expectedSessionId?: string },
): boolean {
  return (
    access.expectedSessionId === undefined ||
    sessionEntryMatchesSelectedTranscript(entry, { sessionId: access.expectedSessionId })
  );
}
