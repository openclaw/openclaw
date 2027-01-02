import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { clearSessionProgressCardForReset } from "../../session-cards/progress-card-store.js";
import { emitSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import {
  deferOpenClawAgentPostCommitPublication,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import type { SessionResetBoundaryWrite } from "./session-accessor.lifecycle-types.js";
import { readActiveTranscriptCoordinate } from "./session-accessor.sqlite-history-projection.js";
import {
  createTranscriptIdentityReader,
  readCurrentProjectionSnapshot,
} from "./session-accessor.sqlite-projection-read.js";
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import type { ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { ensureTranscriptHeader } from "./session-accessor.sqlite-transcript-header.js";
import { appendTranscriptEventInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { cancelWaitingResultsForReset } from "./session-participation-queue.kernel.js";
import {
  buildSessionResetBoundaryEvent,
  createSessionResetBoundaryEvent,
} from "./session-reset-boundary-event.js";
import { resolveResetBoundaryHeaderCwd } from "./transcript-header.js";
import {
  DEFAULT_RESET_TAIL_MESSAGES,
  replayableTranscriptRole,
  selectRecentUserAssistantReplayRecords,
} from "./transcript-replay.js";
import { parseSessionTranscriptTreeEntry } from "./transcript-tree.js";
import type { InternalSessionEntry } from "./types.js";

const RESET_TAIL_ENTRIES = 64;

function planOrdinaryResetTail(
  newestFirst: readonly unknown[],
  reason: SessionResetBoundaryWrite["reason"],
  tailMessages: number,
): { firstKeptEntryId?: string } | undefined {
  const tail: unknown[] = [];
  let messages = 0;
  for (const value of newestFirst) {
    const entry = asOptionalRecord(value);
    if (
      !entry ||
      !readNonBlankString(entry.id) ||
      (Object.hasOwn(entry, "parentId") && !parseSessionTranscriptTreeEntry(entry))
    ) {
      return undefined;
    }
    const endsSession = entry.type === "reset" && (reason === "idle" || reason === "daily");
    if (!endsSession) {
      if (
        entry.type === "reset" ||
        entry.type === "compaction" ||
        entry.customType === BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE
      ) {
        return undefined;
      }
      tail.unshift(entry);
      messages += replayableTranscriptRole(entry) ? 1 : 0;
    }
    if (endsSession || messages >= tailMessages) {
      const [firstKept] = selectRecentUserAssistantReplayRecords(tail, tailMessages);
      return { firstKeptEntryId: readNonBlankString(asOptionalRecord(firstKept)?.id) };
    }
  }
  return undefined;
}

function createIndexedBoundaryEvent(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  boundary: SessionResetBoundaryWrite,
) {
  const event = readCurrentProjectionSnapshot(database, scope, (projection) => {
    const { activeEventCount, indexedSeq, leafEventId } = projection.state;
    if (
      projection.hasUnindexedPrefix ||
      !leafEventId ||
      readActiveTranscriptCoordinate(projection, { activePosition: activeEventCount - 1 })
        ?.event_seq !== indexedSeq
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
    const kept =
      boundary.context === "clear"
        ? {}
        : planOrdinaryResetTail(
            loadTranscriptEventsFromDatabase(database, scope.sessionId, {
              afterEventSeq: indexedSeq - RESET_TAIL_ENTRIES,
              projection: "reset-tail",
            }).toReversed(),
            boundary.reason,
            boundary.tailMessages ?? DEFAULT_RESET_TAIL_MESSAGES,
          );
    if (!kept) {
      return undefined;
    }
    const readIdentity = createTranscriptIdentityReader(database, scope.sessionId);
    return createSessionResetBoundaryEvent({
      ...kept,
      boundaryId: boundary.boundaryId,
      reason: boundary.reason,
      parentId: leafEventId,
      hasEntry: (id) => readIdentity(id) !== undefined,
    });
  });
  return event.kind === "value" ? event.value : undefined;
}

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
  ensureTranscriptHeader(
    database,
    scope,
    resolveResetBoundaryHeaderCwd(previousEntry, boundary.cwd),
    projection,
  );
  const event =
    createIndexedBoundaryEvent(database, scope, boundary) ??
    buildSessionResetBoundaryEvent({
      events: loadTranscriptEventsFromDatabase(database, scope.sessionId, {
        projection: "reset-boundary",
      }),
      ...boundary,
    });
  if (appendTranscriptEventInTransaction(database, scope, event, projection) === false) {
    throw new Error("Failed to append reset boundary for " + scope.sessionKey);
  }
  if (boundary.context === "clear") {
    cancelWaitingResultsForReset(database, scope.sessionKey);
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
