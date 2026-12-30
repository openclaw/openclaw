import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import {
  BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
  isPendingBackgroundResultMessage,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { executeSqliteQueryTakeFirstSync } from "../../infra/kysely-sync.js";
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
  getActiveTranscriptKysely,
  readCurrentProjectionSnapshot,
} from "./session-accessor.sqlite-projection-read.js";
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import type { ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { ensureTranscriptHeader } from "./session-accessor.sqlite-transcript-header.js";
import { readTranscriptEventAtSeqInTransaction } from "./session-accessor.sqlite-transcript-metadata-read.js";
import { appendTranscriptEventInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { cancelWaitingResultsForReset } from "./session-participation-queue.kernel.js";
import {
  buildSessionResetBoundaryEvent,
  createSessionResetBoundaryEvent,
  selectResetTailStart,
  type ResetEventReader,
} from "./session-reset-boundary-event.js";
import { resolveResetBoundaryHeaderCwd } from "./transcript-header.js";
import {
  DEFAULT_REPLAY_MAX_MESSAGES,
  isOmittedFromModelReplay,
  replayableTranscriptRole,
} from "./transcript-replay.js";
import { parseSessionTranscriptTreeEntry } from "./transcript-tree.js";
import type { InternalSessionEntry } from "./types.js";

const RESET_TAIL_ENTRIES = 64;

function planOrdinaryResetTail(
  newestFirst: readonly unknown[],
  reason: SessionResetBoundaryWrite["reason"],
  readEvent: ResetEventReader,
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
    if (endsSession || messages === DEFAULT_REPLAY_MAX_MESSAGES) {
      let omitted = false;
      const firstKeptEntryId = selectResetTailStart(tail, reason, (id, placed) => {
        const event = readEvent(id, placed);
        omitted ||= isOmittedFromModelReplay(asOptionalRecord(event)?.message);
        return event;
      });
      return omitted ? undefined : { firstKeptEntryId };
    }
  }
  return undefined;
}

function readPendingResultFacts(database: OpenClawAgentDatabase, sessionId: string, seq: number) {
  const row = executeSqliteQueryTakeFirstSync(
    database.db,
    getActiveTranscriptKysely(database)
      .selectFrom("session_transcript_active_event_facts")
      .select("dependency_navigation_json")
      .where("session_id", "=", sessionId)
      .where("seq", "=", seq),
  );
  const facts = row && asOptionalRecord(JSON.parse(row.dependency_navigation_json));
  return isPendingBackgroundResultMessage(facts?.message) ? facts : undefined;
}

function createIndexedBoundaryEvent(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  boundary: SessionResetBoundaryWrite,
  readIdentity: ReturnType<typeof createTranscriptIdentityReader>,
  readEvent: ResetEventReader,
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
            readEvent,
          );
    if (!kept) {
      return undefined;
    }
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
  const readIdentity = createTranscriptIdentityReader(database, scope.sessionId);
  const readEvent: ResetEventReader = (id, placed) => {
    const seq = readIdentity(id)?.seq;
    if (seq === undefined) {
      return undefined;
    }
    const pending = placed ? undefined : readPendingResultFacts(database, scope.sessionId, seq);
    return pending ?? readTranscriptEventAtSeqInTransaction(database, scope.sessionId, seq)?.event;
  };
  const event =
    createIndexedBoundaryEvent(database, scope, boundary, readIdentity, readEvent) ??
    buildSessionResetBoundaryEvent({
      events: loadTranscriptEventsFromDatabase(database, scope.sessionId, {
        projection: "reset-boundary",
      }),
      readEvent,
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
