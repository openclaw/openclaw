import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { clearSessionProgressCardForReset } from "../../session-cards/progress-card-store.js";
import { emitSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import {
  deferOpenClawAgentPostCommitPublication,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import type { SessionResetBoundaryWrite } from "./session-accessor.lifecycle-types.js";
import { readCurrentProjectionSnapshot } from "./session-accessor.sqlite-projection-read.js";
import {
  createTranscriptIdentityReader,
  loadTranscriptEventsFromDatabase,
} from "./session-accessor.sqlite-read.js";
import type { ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { readActiveTranscriptEntryIdentityInSnapshot } from "./session-accessor.sqlite-transcript-anchor.js";
import { ensureTranscriptHeader } from "./session-accessor.sqlite-transcript-header.js";
import { appendTranscriptEventInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import {
  buildSessionResetBoundaryEvent,
  createSessionResetBoundaryEvent,
} from "./session-reset-boundary-event.js";
import { resolveResetBoundaryHeaderCwd } from "./transcript-header.js";
import type { InternalSessionEntry } from "./types.js";

function createIndexedClearBoundaryEvent(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  boundary: SessionResetBoundaryWrite,
) {
  if (boundary.context !== "clear") {
    return undefined;
  }
  const event = readCurrentProjectionSnapshot(database, scope, (projection) => {
    const { indexedSeq, leafEventId } = projection.state;
    if (
      projection.hasUnindexedPrefix ||
      !leafEventId ||
      readActiveTranscriptEntryIdentityInSnapshot(projection, leafEventId)?.seq !== indexedSeq
    ) {
      return undefined;
    }
    const [last] = loadTranscriptEventsFromDatabase(database, scope.sessionId, {
      afterEventSeq: indexedSeq - 1,
      projection: "reset-navigation",
    });
    if (asOptionalRecord(last)?.id !== leafEventId) {
      return undefined;
    }
    const readIdentity = createTranscriptIdentityReader(database, scope.sessionId);
    return createSessionResetBoundaryEvent({
      boundaryId: boundary.boundaryId,
      reason: boundary.reason,
      parentId: leafEventId,
      hasEntry: (id) => readIdentity(id) !== undefined,
    });
  });
  return event.kind === "value" ? event.value : undefined;
}

/** Transcript reset and prior-task retirement share the owning guarded transaction. */
export function appendSessionResetBoundary(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  previousEntry: InternalSessionEntry,
  boundary: SessionResetBoundaryWrite,
  projection?: {
    scheduleProjectionReconcile?: boolean;
    onProjectionReconcileNeeded?: () => void;
  },
): boolean {
  // Reset may be the first append; a headerless window cannot be read on the next turn.
  ensureTranscriptHeader(
    database,
    scope,
    resolveResetBoundaryHeaderCwd(previousEntry, boundary.cwd),
    projection,
  );
  const event =
    createIndexedClearBoundaryEvent(database, scope, boundary) ??
    buildSessionResetBoundaryEvent({
      events: loadTranscriptEventsFromDatabase(database, scope.sessionId, {
        projection: "reset-boundary",
      }),
      ...boundary,
    });
  if (appendTranscriptEventInTransaction(database, scope, event, projection) === false) {
    throw new Error("Failed to append reset boundary for " + scope.sessionKey);
  }
  if (
    boundary.context === "clear" &&
    clearSessionProgressCardForReset(database.db, scope.sessionKey)
  ) {
    const { agentId, sessionKey } = scope;
    deferOpenClawAgentPostCommitPublication(database, () => {
      emitSessionLifecycleEvent({ agentId, sessionKey, reason: "progress-card-reset" });
    });
    return true;
  }
  return false;
}
