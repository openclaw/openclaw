import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionRowTranscriptFieldsInDatabase } from "../../gateway/session-row-transcript-backfill.worker.js";
import { readStoredSessionRowTranscriptProjection } from "../../gateway/session-row-transcript-preview.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import { advanceInheritedTranscriptUsageInTransaction } from "../../infra/session-cost-usage-write-through.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly-open.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptV2Database } from "../../state/openclaw-agent-transcript-v2-schema.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { resolveLifecyclePrimaryEntry } from "./session-accessor.sqlite-entry-snapshot.js";
import { decideSqliteParentForkFromTail } from "./session-accessor.sqlite-parent-fork-tail.worker.js";
import {
  buildForkedChildTranscriptEvents,
  planParentForkDecision,
  resolveParentForkSourceTranscript,
  resolveParentForkLimitDecision,
  type ParentForkSourceTranscript,
} from "./session-accessor.sqlite-parent-fork.js";
import {
  hydrateSqliteParentForkEvent,
  planSqliteParentForkSource,
} from "./session-accessor.sqlite-parent-plan.js";
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import type { ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { readTranscriptEventAtSeqInTransaction } from "./session-accessor.sqlite-transcript-metadata-read.js";
import {
  readTranscriptContextVersionInTransaction,
  readTranscriptGenerationInTransaction,
  touchTranscriptMutationInTransaction,
} from "./session-accessor.sqlite-transcript-state.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import {
  readActiveForkPosition,
  readSharedForkPath,
  type SharedForkPath,
} from "./session-fork-path.js";
import {
  canCopySessionForkProjection,
  copySessionForkProjection,
} from "./session-fork-projection-copy.js";
import {
  SessionForkTooLargeError,
  SqliteTranscriptMutationConflictError,
} from "./session-mutation-conflict-error.js";
import type {
  SharedParentForkLimit,
  SharedParentForkRequest,
} from "./session-parent-fork.types.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import { transcriptEventJsonSql } from "./transcript-payload-read.js";
import {
  isCanonicalSessionTranscriptEntry,
  isSessionTranscriptLeafControl,
} from "./transcript-tree.js";
import { shareTranscriptRuns } from "./transcript-v2-ranges.js";
import {
  assertTranscriptV2Coverage,
  isTranscriptV2,
  mayShareTranscript,
} from "./transcript-v2-read.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

export type SessionSharedForkIntent = {
  databaseAgentId: string;
  databasePath: string;
  sourceSessionId: string;
  sourceSessionKey: string;
  forkFrom?: "last-completed";
  sourceVersion: SessionTranscriptContextVersion;
  path: SharedForkPath;
  limit?: Pick<SharedParentForkLimit, "maxTokens">;
};

function readSharedForkPreview(
  database: OpenClawAgentDatabase,
  sessionId: string,
  lastSeq: number,
) {
  const db = getTranscriptKysely<Pick<DB, "session_windows">>(database.db);
  const row = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom("session_windows")
      .select(["row_transcript_json", "row_transcript_updated_at", "transcript_updated_at"])
      .where("session_id", "=", sessionId),
  );
  return row
    ? readStoredSessionRowTranscriptProjection({
        json: row.row_transcript_json,
        updatedAt: row.row_transcript_updated_at,
        transcriptUpdatedAt: row.transcript_updated_at,
        indexedSeq: lastSeq,
      })
    : undefined;
}

type SharedForkInput = {
  sessionKey: string;
  sessionId: string;
  targetSessionId: string;
  parentSessionFile: string;
  forkFrom?: "last-completed";
};

function currentSource(
  database: OpenClawAgentReadOnlyDatabase,
  sessionKey: string,
  sessionId: string,
) {
  const db = getTranscriptKysely<Pick<DB, "session_nodes">>(database.db);
  return (
    executeSqliteQueryTakeFirstSync(
      database.db,
      db
        .selectFrom("session_nodes")
        .select("current_session_id")
        .where("session_key", "=", sessionKey)
        .where("current_session_id", "=", sessionId),
    ) !== undefined
  );
}

export function prepareSharedSessionFork(
  database: OpenClawAgentReadOnlyDatabase,
  input: SharedForkInput,
) {
  if (
    !mayShareTranscript(database.db, input.sessionId) ||
    !currentSource(database, input.sessionKey, input.sessionId) ||
    readSessionColdTranscript(database.db, input.sessionId)
  ) {
    return undefined;
  }
  assertTranscriptV2Coverage(database.db, input.sessionId);
  return selectSharedSessionFork(database, input);
}

export function readSharedParentFork(
  database: OpenClawAgentReadOnlyDatabase,
  { limit, ...request }: SharedParentForkRequest,
) {
  const shared = prepareSharedSessionFork(database, request);
  const decision = shared && limit ? decideSharedForkLimit(database, request, limit) : undefined;
  if (decision) {
    return { decision };
  }
  return shared && limit
    ? { ...shared, sharedFork: { ...shared.sharedFork, limit: { maxTokens: limit.maxTokens } } }
    : shared;
}

/** Whether a prepared fork still describes this chat, apart from messages added since. */
export function isSharedForkSourceCurrent(
  database: OpenClawAgentReadOnlyDatabase,
  sessionId: string,
  { sharedFork }: { sharedFork: SessionSharedForkIntent },
): boolean {
  return (
    sharedFork.sourceSessionId === sessionId &&
    sharedFork.sourceVersion.generation ===
      readTranscriptContextVersionInTransaction(database, sessionId).generation
  );
}

const SHARED_FORK_TAIL = 64;

type ForkRow = { seq: number; event: TranscriptEvent };

function getForkSelectionKysely(database: OpenClawAgentReadOnlyDatabase) {
  return getTranscriptKysely<
    Pick<
      DB,
      "session_transcript_active_events" | "transcript_event_identities" | "transcript_events"
    >
  >(database.db);
}

const FORK_PAYLOAD_BATCH = 500;

function readActiveForkTail(
  database: OpenClawAgentReadOnlyDatabase,
  sessionId: string,
  count: number,
) {
  const db = getForkSelectionKysely(database);
  const selected = executeSqliteQuerySync(
    database.db,
    db
      .selectFrom("session_transcript_active_events")
      .select(["active_position", "event_seq"])
      .where("session_id", "=", sessionId)
      .orderBy("active_position", "desc")
      .limit(count),
  ).rows.toReversed();
  const events = new Map<number, TranscriptEvent>();
  for (let start = 0; start < selected.length; start += FORK_PAYLOAD_BATCH) {
    const seqs = selected.slice(start, start + FORK_PAYLOAD_BATCH).map((row) => row.event_seq);
    const rows = executeSqliteQuerySync(
      database.db,
      db
        .selectFrom("transcript_events")
        .select("seq")
        .select(transcriptEventJsonSql(database.db).as("event_json"))
        .where("session_id", "=", sessionId)
        .where("seq", "in", seqs),
    ).rows;
    for (const row of rows) {
      const event: TranscriptEvent = JSON.parse(row.event_json);
      events.set(row.seq, event);
    }
  }
  return selected.flatMap((row) => {
    const event = events.get(row.event_seq);
    return event === undefined
      ? []
      : [{ position: row.active_position, seq: row.event_seq, event }];
  });
}

type ForkMarker = { seq: number; event_type: string | null };

function readForkMarkers(database: OpenClawAgentReadOnlyDatabase, sessionId: string): ForkMarker[] {
  return executeSqliteQuerySync(
    database.db,
    getForkSelectionKysely(database)
      .selectFrom("transcript_event_identities")
      .select(["seq", "event_type"])
      .where("session_id", "=", sessionId)
      .where("event_type", "in", ["leaf", "label", "compaction", "reset"])
      .orderBy("seq"),
  ).rows;
}

function pathIncludes(path: SharedForkPath, seq: number): boolean {
  return path.runs.some((run) => run.first <= seq && seq < run.end);
}

function readTrailingForkRows(
  database: OpenClawAgentReadOnlyDatabase,
  sessionId: string,
  active: ForkRow,
  markers: readonly ForkMarker[],
): ForkRow[] | undefined {
  const leaf = markers.findLast((marker) => marker.event_type === "leaf");
  const first = leaf && leaf.seq > active.seq ? leaf.seq : active.seq + 1;
  const rows = executeSqliteQuerySync(
    database.db,
    getForkSelectionKysely(database)
      .selectFrom("transcript_events")
      .select("seq")
      .select(transcriptEventJsonSql(database.db).as("event_json"))
      .where("session_id", "=", sessionId)
      .where("seq", ">=", first)
      .orderBy("seq")
      .limit(SHARED_FORK_TAIL + 1),
  ).rows;
  return rows.length > SHARED_FORK_TAIL
    ? undefined
    : rows.map((row) => {
        const event: TranscriptEvent = JSON.parse(row.event_json);
        return { seq: row.seq, event };
      });
}

function readForkEventType(
  database: OpenClawAgentReadOnlyDatabase,
  sessionId: string,
  eventId: string,
) {
  return executeSqliteQueryTakeFirstSync(
    database.db,
    getForkSelectionKysely(database)
      .selectFrom("transcript_event_identities")
      .select("event_type")
      .where("session_id", "=", sessionId)
      .where("event_id", "=", eventId),
  );
}

function rewritesOlderBoundary(
  database: OpenClawAgentReadOnlyDatabase,
  sessionId: string,
  path: SharedForkPath,
  beforeSeq: number,
  markers: readonly ForkMarker[],
): boolean {
  return markers.some((marker) => {
    if (
      (marker.event_type !== "compaction" && marker.event_type !== "reset") ||
      marker.seq >= beforeSeq ||
      !pathIncludes(path, marker.seq)
    ) {
      return false;
    }
    const event = readTranscriptEventAtSeqInTransaction(database, sessionId, marker.seq)?.event;
    const kept = isRecord(event) ? event.firstKeptEntryId : undefined;
    const target =
      typeof kept === "string" ? readForkEventType(database, sessionId, kept) : undefined;
    return target !== undefined && !isCanonicalSessionTranscriptEntry({ type: target.event_type });
  });
}

function readForkLabels(
  database: OpenClawAgentReadOnlyDatabase,
  sessionId: string,
  path: SharedForkPath,
  endPosition: number,
  markers: readonly ForkMarker[],
): ParentForkSourceTranscript["labelsToWrite"] | undefined {
  const labels = markers
    .filter((marker) => marker.event_type === "label")
    .toSorted((left, right) => left.seq - right.seq);
  const first = labels.findIndex((marker) => !pathIncludes(path, marker.seq));
  const rows = first < 0 ? [] : labels.slice(first);
  if (rows.length > SHARED_FORK_TAIL) {
    return undefined;
  }
  const latest = new Map<string, ParentForkSourceTranscript["labelsToWrite"][number]>();
  for (const row of rows) {
    const event = readTranscriptEventAtSeqInTransaction(database, sessionId, row.seq)?.event;
    if (!isIndexedSessionEntry(event) || event.type !== "label") {
      continue;
    }
    const { targetId, timestamp } = event;
    if (pathIncludes(path, row.seq)) {
      latest.delete(targetId);
      continue;
    }
    const target = readActiveForkPosition(database, sessionId, targetId);
    if (target && target.position < endPosition && target.seq < row.seq) {
      latest.set(targetId, { targetId, label: event.label || undefined, timestamp });
    }
  }
  return [...latest.values()];
}

function selectSharedSessionFork(
  database: OpenClawAgentReadOnlyDatabase,
  input: SharedForkInput,
  earlier?: SharedForkPath,
): { events: TranscriptEvent[]; sharedFork: SessionSharedForkIntent } | undefined {
  if (
    !isTranscriptV2(database.db, input.sessionId) ||
    readSessionColdTranscript(database.db, input.sessionId)
  ) {
    return undefined;
  }
  const sourceVersion = readTranscriptContextVersionInTransaction(database, input.sessionId);
  const head = sourceVersion.rawSeq;
  if (head === null || head < 1 || !canCopySessionForkProjection(database, input.sessionId, head)) {
    return undefined;
  }
  const header = readTranscriptEventAtSeqInTransaction(database, input.sessionId, 0)?.event;
  if (!isRecord(header) || header.type !== "session" || header.id !== input.sessionId) {
    return undefined;
  }
  const markers = readForkMarkers(database, input.sessionId);
  for (let count = SHARED_FORK_TAIL; ; count *= 4) {
    const tail = readActiveForkTail(database, input.sessionId, count);
    const first = tail[0];
    const active = tail.at(-1);
    const trailing = active && readTrailingForkRows(database, input.sessionId, active, markers);
    if (!first || !active || !trailing || !isRecord(active.event)) {
      return undefined;
    }
    const known = new Set(tail.flatMap(({ event }) => (isRecord(event) ? [event.id] : [])));
    const control = trailing[0]?.event;
    if (
      isSessionTranscriptLeafControl(control) &&
      (control.targetId !== active.event.id ||
        (typeof control.appendParentId === "string" && !known.has(control.appendParentId)))
    ) {
      return undefined;
    }
    const entries = tail.map(({ event }, index) =>
      index === 0 && isRecord(event) ? { ...event, parentId: null } : event,
    );
    const source = resolveParentForkSourceTranscript(
      [header, ...entries, ...trailing.map(({ event }) => event)],
      input.forkFrom,
    );
    const branch = source?.branchEntries ?? [];
    const complete = tail.length < count;
    const decided = branch.some(
      (entry) =>
        isRecord(entry) &&
        isRecord(entry.message) &&
        (entry.message.role === "assistant" ||
          (complete && !input.forkFrom && entry.message.role === "user")),
    );
    if (!source || !decided) {
      if (complete) {
        return undefined;
      }
      continue;
    }
    const last = tail[branch.length - 1];
    const path = last && readSharedForkPath(database, input.sessionId, last.position + 1, earlier);
    const labelsToWrite =
      path && readForkLabels(database, input.sessionId, path, last.position + 1, markers);
    if (
      !path ||
      !labelsToWrite ||
      branch.some((entry, index) => entry !== entries[index]) ||
      rewritesOlderBoundary(database, input.sessionId, path, first.seq, markers)
    ) {
      return undefined;
    }
    const events = buildForkedChildTranscriptEvents({
      source: { ...source, labelsToWrite },
      parentSessionFile: input.parentSessionFile,
      targetSessionId: input.targetSessionId,
    });
    const own = events.slice(branch.length + 1);
    const leaf = own.at(-1);
    if (isSessionTranscriptLeafControl(leaf) && leaf.appendParentId !== leaf.targetId) {
      return undefined;
    }
    if (
      own.some(
        (event) =>
          isRecord(event) &&
          typeof event.id === "string" &&
          readForkEventType(database, input.sessionId, event.id) !== undefined,
      )
    ) {
      return undefined;
    }
    return {
      events: [events[0], ...own],
      sharedFork: {
        databaseAgentId: database.agentId,
        databasePath: database.path,
        sourceSessionId: input.sessionId,
        sourceSessionKey: input.sessionKey,
        forkFrom: input.forkFrom,
        sourceVersion,
        path,
      },
    };
  }
}

function appendForkedTail(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  own: readonly TranscriptEvent[],
): void {
  const controls = isSessionTranscriptLeafControl(own.at(-1)) ? 1 : 0;
  const entries = own.length - controls;
  for (const events of [own.slice(0, entries), own.slice(entries)]) {
    if (events.length) {
      appendTranscriptEventsInTransaction(database, scope, events, {
        transcriptStorage: "v2",
        readBranchPath: () => undefined,
      });
    }
  }
}

export function decideSharedForkLimit(
  database: OpenClawAgentReadOnlyDatabase,
  { sessionId, forkFrom }: Pick<SharedForkInput, "sessionId" | "forkFrom">,
  limit: SharedParentForkLimit,
) {
  const tail = decideSqliteParentForkFromTail(database, limit.parentEntry, {
    forkFrom,
    maxTokens: limit.maxTokens,
  });
  if (tail) {
    return tail.status === "skip" ? tail : undefined;
  }
  const source = planSqliteParentForkSource(database, sessionId, forkFrom);
  return (
    source &&
    resolveParentForkLimitDecision(
      { ...limit, enforceTokenLimit: true, forkFrom },
      source,
      (event) => hydrateSqliteParentForkEvent(database, sessionId, event),
    )
  );
}

export function commitSharedSessionFork(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  prepared: readonly TranscriptEvent[],
  intent: SessionSharedForkIntent,
): void {
  if (!mayShareTranscript(database.db, intent.sourceSessionId)) {
    throw new SqliteTranscriptMutationConflictError(intent.sourceSessionId);
  }
  if (
    !database.db.isTransaction ||
    intent.databaseAgentId !== database.agentId ||
    intent.databasePath !== database.path ||
    intent.sourceSessionId === scope.sessionId ||
    !isRecord(prepared[0]) ||
    prepared[0].type !== "session" ||
    prepared[0].id !== scope.sessionId ||
    typeof prepared[0].parentSession !== "string" ||
    intent.path.lastSeq > (intent.sourceVersion.rawSeq ?? 0) ||
    !currentSource(database, intent.sourceSessionKey, intent.sourceSessionId) ||
    readSessionColdTranscript(database.db, intent.sourceSessionId)
  ) {
    throw new SqliteTranscriptMutationConflictError(intent.sourceSessionId);
  }
  const current = readTranscriptContextVersionInTransaction(database, intent.sourceSessionId);
  const sourceHead = current.rawSeq;
  if (
    current.generation !== intent.sourceVersion.generation ||
    sourceHead === null ||
    sourceHead < intent.path.lastSeq
  ) {
    throw new SqliteTranscriptMutationConflictError(intent.sourceSessionId);
  }
  const db = getTranscriptKysely<
    TranscriptV2Database &
      Pick<DB, "transcript_events" | "transcript_event_identities" | "session_windows">
  >(database.db);
  if (
    executeSqliteQueryTakeFirstSync(
      database.db,
      db
        .selectFrom("transcript_events")
        .select("seq")
        .where("session_id", "=", scope.sessionId)
        .limit(1),
    )
  ) {
    throw new Error("Shared transcript fork requires a new destination");
  }
  let events = prepared;
  let path = intent.path;
  const input = {
    sessionKey: intent.sourceSessionKey,
    sessionId: intent.sourceSessionId,
    parentSessionFile: prepared[0].parentSession,
    targetSessionId: scope.sessionId,
    forkFrom: intent.forkFrom,
  };
  const unchanged = sameSessionTranscriptContextVersion(intent.sourceVersion, current);
  if (intent.limit) {
    const parentEntry = resolveLifecyclePrimaryEntry(database, {
      canonicalKey: input.sessionKey,
      storeKeys: [input.sessionKey],
    })?.entry;
    if (parentEntry?.sessionId !== input.sessionId) {
      throw new SqliteTranscriptMutationConflictError(input.sessionId);
    }
    const decision = unchanged
      ? planParentForkDecision(parentEntry, undefined, {
          maxTokens: intent.limit.maxTokens,
          preferTranscriptEstimate: input.forkFrom === "last-completed",
        })
      : decideSharedForkLimit(database, input, { ...intent.limit, parentEntry });
    if (decision?.status === "skip") {
      throw new SessionForkTooLargeError(
        `parent session is too large to fork (${decision.parentTokens}/${decision.maxTokens} tokens)`,
      );
    }
  }
  if (!unchanged) {
    const selected = selectSharedSessionFork(database, input, intent.path);
    if (!selected) {
      const source = resolveParentForkSourceTranscript(
        loadTranscriptEventsFromDatabase(database, input.sessionId),
        input.forkFrom,
      );
      if (!source) {
        throw new SqliteTranscriptMutationConflictError(input.sessionId);
      }
      appendTranscriptEventsInTransaction(
        database,
        scope,
        buildForkedChildTranscriptEvents({ ...input, source }),
        { transcriptStorage: "v2" },
      );
      return;
    }
    events = selected.events;
    path = selected.sharedFork.path;
  }
  const [header, ...own] = events;
  if (!header) {
    throw new SqliteTranscriptMutationConflictError(intent.sourceSessionId);
  }
  publishSharedTranscript(database, scope, {
    sourceSessionId: intent.sourceSessionId,
    sourceHead,
    header,
    path,
  });
  appendForkedTail(database, scope, own);
}

export function publishSharedTranscript(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  source: {
    sourceSessionId: string;
    sourceHead: number;
    header: TranscriptEvent;
    path: SharedForkPath;
  },
): void {
  const { sourceSessionId, sourceHead, path } = source;
  const { lastSeq } = path;
  withSqliteDatabaseWriteScope(
    database.db,
    [scope.sessionKey, sqliteSessionIdWriteScope(scope.sessionId)],
    () => {
      appendTranscriptEventsInTransaction(database, scope, [source.header], {
        transcriptStorage: "v2",
        scheduleProjectionReconcile: false,
      });
      shareTranscriptRuns(database.db, sourceSessionId, scope.sessionId, path.runs);
      copySessionForkProjection(
        database,
        sourceSessionId,
        scope.sessionId,
        sourceHead,
        lastSeq,
        path.leafEventId,
      );
      const preview =
        (lastSeq === sourceHead
          ? readSharedForkPreview(database, sourceSessionId, lastSeq)
          : undefined) ??
        readSessionRowTranscriptFieldsInDatabase(database, {
          ...scope,
          storePath: database.path,
        });
      if (!preview || preview.indexedSeq !== lastSeq) {
        throw new SqliteTranscriptMutationConflictError(sourceSessionId);
      }
      advanceInheritedTranscriptUsageInTransaction(
        database.db,
        { agentId: scope.agentId, sessionId: scope.sessionId, storePath: database.path },
        lastSeq,
        () => readTranscriptGenerationInTransaction(database, scope.sessionId),
      );
      touchTranscriptMutationInTransaction(database, scope.sessionId, {
        projectionReady: true,
        rowTranscript: preview,
      });
    },
  );
}

export function appendCreatedTranscriptInTransaction(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  events: Iterable<TranscriptEvent>,
  sharedFork?: SessionSharedForkIntent,
): void {
  if (sharedFork) {
    commitSharedSessionFork(database, scope, [...events], sharedFork);
  } else {
    appendTranscriptEventsInTransaction(database, scope, events);
  }
}
