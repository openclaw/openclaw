import { collectSessionContextEntryFact } from "../../../packages/agent-core/src/harness/session/session.js";
import type { SessionTreeEntry } from "../../../packages/agent-core/src/harness/types.js";
import { clearSessionProgressCardForReset } from "../../session-cards/progress-card-store.js";
import { emitSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import {
  deferOpenClawAgentPostCommitPublication,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import type { SessionResetBoundaryWrite } from "./session-accessor.lifecycle-types.js";
import {
  createTranscriptIdentityReader,
  readCurrentProjectionSnapshot,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import {
  loadTranscriptEventsFromDatabase,
  readActiveResetPlanningEntries,
} from "./session-accessor.sqlite-read.js";
import type { ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { readActiveTranscriptEntryIdentityInSnapshot } from "./session-accessor.sqlite-transcript-anchor.js";
import { ensureTranscriptHeader } from "./session-accessor.sqlite-transcript-header.js";
import { appendTranscriptEventInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import {
  buildSessionResetBoundaryEvent,
  createSessionResetBoundaryEvent,
  projectResetTailEntries,
  resetKeepsCurrentSessionOnly,
} from "./session-reset-boundary-event.js";
import { resolveResetBoundaryHeaderCwd } from "./transcript-header.js";
import { REPLAY_TAIL_MAX_MESSAGES, replayableTranscriptRole } from "./transcript-replay.js";
import type { InternalSessionEntry } from "./types.js";

const RESET_TAIL_PAGE_SIZE = 64;

function readResetTailEntries(
  projection: CurrentTranscriptProjection,
  reason: SessionResetBoundaryWrite["reason"],
): unknown[] {
  let start = projection.state.activeEventCount;
  let entries: SessionTreeEntry[] = [];
  const extendTo = (position: number) => {
    entries = [...readActiveResetPlanningEntries(projection, position, start), ...entries];
    return position;
  };
  const latestBoundary = () =>
    entries.findLast((entry) => entry.type === "reset" || entry.type === "compaction");
  const earliestReference = () => {
    const boundary = latestBoundary();
    const ids = new Set(
      entries.flatMap((entry) => {
        const placed = collectSessionContextEntryFact(entry).placementResultIds;
        return placed && !("invalid" in placed) ? placed : [];
      }),
    );
    if (
      boundary?.firstKeptEntryId &&
      !(boundary.type === "reset" && resetKeepsCurrentSessionOnly(reason))
    ) {
      ids.add(boundary.firstKeptEntryId);
    }
    for (const entry of entries) {
      ids.delete(entry.id);
    }
    const positions = Array.from(
      ids,
      (id) => readActiveTranscriptEntryIdentityInSnapshot(projection, id)?.activePosition ?? start,
    );
    return Math.min(start, ...positions);
  };
  for (let size = RESET_TAIL_PAGE_SIZE; start > 0; size *= 2) {
    start = extendTo(Math.max(0, start - size));
    for (let next = earliestReference(); next < start; next = earliestReference()) {
      start = extendTo(next);
    }
    if (
      latestBoundary() ||
      projectResetTailEntries(entries, reason).filter(replayableTranscriptRole).length >=
        REPLAY_TAIL_MAX_MESSAGES
    ) {
      break;
    }
  }
  return entries;
}

function readIndexedResetPlan(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  boundary: SessionResetBoundaryWrite,
) {
  const plan = readCurrentProjectionSnapshot(database, scope, (projection) => {
    const { activeEventCount, leafEventId } = projection.state;
    if (projection.hasUnindexedPrefix || (leafEventId === null && activeEventCount > 0)) {
      return undefined;
    }
    const readIdentity = createTranscriptIdentityReader(database, scope.sessionId);
    return {
      parentId: leafEventId,
      hasEntry: (id: string) => readIdentity(id) !== undefined,
      activeEntries:
        boundary.context === "preserve-tail"
          ? readResetTailEntries(projection, boundary.reason)
          : [],
    };
  });
  return plan.kind === "value" ? plan.value : undefined;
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
  const indexed = readIndexedResetPlan(database, scope, boundary);
  const event = indexed
    ? createSessionResetBoundaryEvent({ ...boundary, ...indexed })
    : buildSessionResetBoundaryEvent({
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
