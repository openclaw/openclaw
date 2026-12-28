import {
  readSessionTranscriptRunId,
  resolveTerminalAssistantTranscriptRunId,
} from "../../sessions/transcript-events.js";
import { extractAssistantPhaseText } from "../../shared/chat-message-content.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import {
  findAssistantTranscriptEventInDatabase,
  readTranscriptEventMessage,
} from "./session-accessor.sqlite-read.js";
import type { ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { readActiveTranscriptEntryAnchorInTransaction } from "./session-accessor.sqlite-transcript-anchor.js";
import { readIdempotencyKeyOwner } from "./session-accessor.sqlite-transcript-identity.js";
import type { SessionTranscriptTurnMessageAppend } from "./session-accessor.types.js";
import type { SqliteSessionTurnOptions } from "./session-turn.types.js";
import { resolveSessionWorkStartError } from "./session-work-start.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export function sessionTurnPredicateMatches(
  database: OpenClawAgentDatabase,
  resolved: ResolvedTranscriptScope,
  predicate: SessionTranscriptTurnMessageAppend["predicate"],
): boolean {
  if (!predicate) {
    return true;
  }
  if (predicate.kind === "active-entry") {
    if (
      !readActiveTranscriptEntryAnchorInTransaction({
        database,
        resolved,
        entryId: predicate.entryId,
      })
    ) {
      throw new Error(predicate.errorMessage);
    }
    return true;
  }
  if (predicate.kind === "message-unsaved") {
    return !readIdempotencyKeyOwner(database, resolved.sessionId, predicate.idempotencyKey);
  }
  const latest = findAssistantTranscriptEventInDatabase(database, resolved.sessionId);
  const message = latest ? readTranscriptEventMessage(latest.event) : undefined;
  return (
    resolveTerminalAssistantTranscriptRunId(message, readSessionTranscriptRunId(message)) !==
      predicate.runId || extractAssistantPhaseText(message)?.trim() !== predicate.text
  );
}

export function assertSessionTurnAcceptedResult(
  sessionKey: string,
  entry: SessionEntry,
  options: SqliteSessionTurnOptions,
): void {
  const guard = options.acceptedResultGuard;
  if (!guard) {
    return;
  }
  if (entry.activeWriterRunId !== (guard.expectedWriterRunId ?? undefined)) {
    throw new Error(guard.errorMessage);
  }
  const error = resolveSessionWorkStartError(sessionKey, entry, {
    expectedSessionId: options.expectedSessionId,
    purpose: "accepted-result-settlement",
  });
  if (error) {
    throw new Error(error);
  }
}
