import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readBackgroundResultPlacement } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly-open.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type {
  SessionParentForkDecision,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import { decideSqliteParentForkFromTail } from "./session-accessor.sqlite-parent-fork-tail.worker.js";
import {
  buildForkedChildTranscriptEvents,
  measureParentForkPrompt,
  planParentForkDecision,
  readParentForkUsage,
  resolveParentForkSourceTranscript,
  type ParentForkSourceTranscript,
} from "./session-accessor.sqlite-parent-fork.js";
import {
  hydrateSqliteParentForkEvent,
  planSqliteParentForkSource,
} from "./session-accessor.sqlite-parent-plan.js";
import { readTranscriptEventAtSeqInTransaction } from "./session-accessor.sqlite-transcript-metadata-read.js";
import { readTranscriptContextVersionInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import {
  readActiveForkPosition,
  readSharedForkPath,
  type SharedForkPath,
} from "./session-fork-path.js";
import { canCopySessionForkProjection } from "./session-fork-projection-copy.js";
import type {
  SharedParentForkLimit,
  SharedParentForkRequest,
} from "./session-parent-fork.types.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import { transcriptEventJsonSql } from "./transcript-payload-read.js";
import {
  isCanonicalSessionTranscriptEntry,
  isSessionTranscriptLeafControl,
} from "./transcript-tree.js";
import { canShareTranscript } from "./transcript-v2-convert.worker.js";
import { assertTranscriptV2Coverage, mayShareTranscript } from "./transcript-v2-read.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

type SharedForkSizeBound = { tokens: number; rewrittenAt: number };

export type SessionSharedForkIntent = {
  databaseAgentId: string;
  databasePath: string;
  sourceSessionId: string;
  sourceSessionKey: string;
  forkFrom?: "last-completed";
  sourceVersion: SessionTranscriptContextVersion;
  path: SharedForkPath;
  limit?: Pick<SharedParentForkLimit, "maxTokens"> & { sizeBound?: SharedForkSizeBound };
};

type SharedForkInput = {
  sessionKey: string;
  sessionId: string;
  targetSessionId: string;
  parentSessionFile: string;
  forkFrom?: "last-completed";
};

export function isCurrentForkSource(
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
    !isCurrentForkSource(database, input.sessionKey, input.sessionId) ||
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
  if (!shared || !limit) {
    return shared;
  }
  const { decision, sizeBound } = decideSharedForkLimit(database, request, limit);
  return decision
    ? { decision }
    : {
        ...shared,
        sharedFork: { ...shared.sharedFork, limit: { maxTokens: limit.maxTokens, sizeBound } },
      };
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
      | "session_transcript_active_events"
      | "transcript_event_identities"
      | "transcript_events"
      | "transcript_rewrite_watermarks"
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
  return readForkRowsFrom(
    database,
    sessionId,
    leaf && leaf.seq > active.seq ? leaf.seq : active.seq + 1,
  );
}

function readForkRowsFrom(
  database: OpenClawAgentReadOnlyDatabase,
  sessionId: string,
  first: number,
): ForkRow[] | undefined {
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

export function selectSharedSessionFork(
  database: OpenClawAgentReadOnlyDatabase,
  input: SharedForkInput,
  earlier?: SharedForkPath,
): { events: TranscriptEvent[]; sharedFork: SessionSharedForkIntent } | undefined {
  if (
    !canShareTranscript(database.db, input.sessionId) ||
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

function readTranscriptRewriteTime(database: OpenClawAgentReadOnlyDatabase, sessionId: string) {
  return executeSqliteQueryTakeFirstSync(
    database.db,
    getForkSelectionKysely(database)
      .selectFrom("transcript_rewrite_watermarks")
      .select("updated_at")
      .where("session_id", "=", sessionId),
  )?.updated_at;
}

function readForkGrowth(
  database: OpenClawAgentReadOnlyDatabase,
  sessionId: string,
  path: SharedForkPath,
): number | undefined {
  let bytes = 0;
  let parentId: unknown = path.leafEventId;
  for (const { event } of readForkRowsFrom(database, sessionId, path.lastSeq + 1) ?? [
    { event: null },
  ]) {
    if (
      !isIndexedSessionEntry(event) ||
      event.parentId !== parentId ||
      Object.hasOwn(event, "appendMode") ||
      !["message", "custom_message", "custom", "model_change"].includes(event.type) ||
      readBackgroundResultPlacement(event) ||
      readParentForkUsage(event)
    ) {
      return undefined;
    }
    bytes += Buffer.byteLength(JSON.stringify(event)) + 1;
    parentId = event.id;
  }
  return Math.ceil(bytes / 4);
}

export function decideSharedForkLimit(
  database: OpenClawAgentReadOnlyDatabase,
  { sessionId, forkFrom }: Pick<SharedForkInput, "sessionId" | "forkFrom">,
  limit: SharedParentForkLimit,
  planned?: Pick<SessionSharedForkIntent, "limit" | "path">,
): {
  decision?: Extract<SessionParentForkDecision, { status: "skip" }>;
  sizeBound?: SharedForkSizeBound;
} {
  const { maxTokens, parentEntry } = limit;
  const refuse = (decision: SessionParentForkDecision) =>
    decision.status === "skip" ? { decision } : {};
  const tail = decideSqliteParentForkFromTail(database, parentEntry, { forkFrom, maxTokens });
  if (tail) {
    return refuse(tail);
  }
  const options = { maxTokens, preferTranscriptEstimate: forkFrom === "last-completed" };
  const rewrittenAt = readTranscriptRewriteTime(database, sessionId);
  const earlier = planned?.limit?.sizeBound;
  const growth =
    planned && earlier && earlier.rewrittenAt === rewrittenAt
      ? readForkGrowth(database, sessionId, planned.path)
      : undefined;
  if (
    earlier &&
    growth !== undefined &&
    planParentForkDecision(parentEntry, earlier.tokens + growth, options).status === "fork"
  ) {
    return {};
  }
  const source = planSqliteParentForkSource(database, sessionId, forkFrom);
  if (!source) {
    return {};
  }
  const { tokens, bound } = measureParentForkPrompt(source, (event) =>
    hydrateSqliteParentForkEvent(database, sessionId, event),
  );
  return {
    ...refuse(planParentForkDecision(parentEntry, tokens, options)),
    ...(rewrittenAt !== undefined ? { sizeBound: { tokens: bound, rewrittenAt } } : {}),
  };
}

export type SharedMessageCutPath = {
  sessionId: string;
  generation: SessionTranscriptContextVersion["generation"];
  path: SharedForkPath;
};

export function readSharedMessageCutPath(
  database: OpenClawAgentReadOnlyDatabase,
  { sessionId, entryId }: { sessionId: string; entryId: string },
): SharedMessageCutPath | undefined {
  if (!canShareTranscript(database.db, sessionId)) {
    return undefined;
  }
  const { generation } = readTranscriptContextVersionInTransaction(database, sessionId);
  const position = readActiveForkPosition(database, sessionId, entryId)?.position;
  const path = position ? readSharedForkPath(database, sessionId, position) : undefined;
  return path && { sessionId, generation, path };
}
