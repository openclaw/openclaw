import {
  createVisibleAssistantResultEventMatcher,
  matchesCurrentBranchOnly,
  matchesTranscriptEvent,
} from "../../sessions/transcript-visible-record.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import {
  readCurrentProjectionSnapshot,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import {
  findTranscriptEventInDatabase,
  readTranscriptEventId,
} from "./session-accessor.sqlite-read.js";
import {
  readActiveTranscriptEntryAnchorFromProjection,
  readActiveTranscriptEntryAnchorInTransaction,
} from "./session-accessor.sqlite-transcript-anchor.js";
import { readIdempotencyKeyOwner } from "./session-accessor.sqlite-transcript-identity.js";
import { assertSessionTranscriptHot } from "./session-cold-storage-state.js";
import { SessionTranscriptProjectionUnavailableError } from "./session-transcript-projection-error.js";
import type { SessionTranscriptEventMatchRequest } from "./session-transcript-worker-read.types.js";

export function findTranscriptEventMatchingInDatabase(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  request: SessionTranscriptEventMatchRequest,
): { event: TranscriptEvent } | undefined {
  const { target, match } = request;
  if (
    match.kind === "idempotency" &&
    match.key.length > 0 &&
    match.key === match.key.trim() &&
    !readIdempotencyKeyOwner(database, target.sessionId, match.key)
  ) {
    assertSessionTranscriptHot(database.db, target.sessionId);
    return undefined;
  }
  const matchesVisibleFinal =
    match.kind === "visible-final"
      ? createVisibleAssistantResultEventMatcher(match.runId, {
          excludeMirrors: match.excludeMirrors,
        })
      : undefined;
  const read = (projection?: CurrentTranscriptProjection) => {
    if (match.kind === "acp-request" && projection?.hasUnindexedPrefix) {
      throw new SessionTranscriptProjectionUnavailableError(target.sessionId);
    }
    const matches = (event: TranscriptEvent) => {
      const entryId = readTranscriptEventId(event);
      return (
        (matchesVisibleFinal ? matchesVisibleFinal(event) : matchesTranscriptEvent(event, match)) &&
        ((match.kind !== "active-assistant" && !matchesCurrentBranchOnly(match)) ||
          Boolean(
            entryId &&
            target.sessionKey &&
            (projection
              ? readActiveTranscriptEntryAnchorFromProjection(projection, entryId)
              : readActiveTranscriptEntryAnchorInTransaction({
                  database,
                  resolved: { ...target, sessionKey: target.sessionKey },
                  entryId,
                })),
          ))
      );
    };
    return findTranscriptEventInDatabase(
      database,
      target.sessionId,
      matches,
      match.kind === "latest"
        ? undefined
        : (event) => matchesTranscriptEvent(event, match, "navigation"),
      {
        diagnostics: request.diagnostics,
        order: match.kind === "earliest-raw-bracket" ? "asc" : "desc",
        ...(match.kind === "custom-entry" ? { eventType: "custom" } : {}),
      },
    );
  };
  if (!matchesCurrentBranchOnly(match)) {
    return read();
  }
  const snapshot = readCurrentProjectionSnapshot(
    { ...database, agentId: target.databaseAgentId ?? target.agentId },
    target,
    read,
  );
  if (snapshot.kind === "unavailable") {
    throw new SessionTranscriptProjectionUnavailableError(target.sessionId);
  }
  return snapshot.value;
}
