// Reset boundaries project a logical message window without rewriting raw cursor positions.
import type { SessionTreeEntry } from "@openclaw/agent-core";
import { sql } from "kysely";
import { selectResetKeptEntries } from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { jsonArrayElements, jsonValid } from "../../infra/database-engine/json-values.js";
import { registerNodeSqliteDisposeCallback } from "../../infra/kysely-sync-cache-state.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { sqlPublicationAnchor } from "../../infra/sql-connection.js";
import { hasUncommittedSqliteWrites } from "../../infra/sqlite-schema-facts.js";
import {
  iterateUnindexedActiveTranscriptNavigation,
  iterateUnindexedTranscriptNavigation,
} from "./session-accessor.sqlite-history-navigation.js";
import type {
  UnindexedActiveTranscriptNavigation,
  UnindexedHistoryControl,
  UnindexedTranscriptNavigation,
} from "./session-accessor.sqlite-history-navigation.types.js";
import {
  getActiveTranscriptKysely,
  selectActiveTranscriptEventRows,
  selectActiveTranscriptIdentityRows,
  selectActiveTranscriptMetadataRows,
  getMessageRangeReaders,
  selectMessageRows,
  selectMessagePayload,
  selectMessageMetadata,
  type MessageRangeSelection,
  parseActiveTranscriptMessageRow,
  selectBoundedMessagePayload,
  type CurrentTranscriptProjection,
  type SessionTranscriptMessageEvent,
} from "./session-accessor.sqlite-projection-read.js";
import type { SessionTranscriptContextStats } from "./session-transcript-projection-facts.types.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import {
  transcriptEventModelNavigationSql,
  transcriptEventNavigationSql,
  transcriptEventResetNavigationSql,
  transcriptPredicateSql,
} from "./transcript-payload.js";
import { assertTranscriptNavigationValid } from "./transcript-predicate-fields.js";

type VisibleMessagePositions = {
  boundaryActivePosition?: number;
  kept: number[];
  postStart: number;
  total: number;
};

type ResetMessageWindow = {
  boundarySeq: number;
  boundaryType: "reset" | "compaction";
  firstKeptActivePosition?: number;
  contextPrefixEventCount: number;
  keptMessagePositions: number[];
  contextPrefixSizeBytes: number;
  postBoundaryMessagePosition: number;
  boundaryActivePosition: number;
};

type ResetMessageWindowCacheEntry = {
  database: CurrentTranscriptProjection["database"]["db"];
  generation: string | undefined;
  indexedSeq: number;
} & (
  | {
      window: ResetMessageWindow | null;
      stats?: {
        version: CurrentTranscriptProjection["version"];
        value: Readonly<SessionTranscriptContextStats>;
      };
    }
  | { controls: readonly UnindexedTranscriptNavigation[] }
);

// History readers span compactions (their window closes only at a reset). The preflight
// fuse must measure the transcript the model will actually see, which a compaction rewrites
// too; measuring it on the history scope keeps the fuse latched after the first compaction.
// Reset-window cursors close only at a reset, like history, but keep every retained message
// role, like context, so context engines receive retained tool calls with their results.
type BoundaryWindowScope = "history" | "context" | "reset";

function isWindowBoundary(eventType: unknown, scope: BoundaryWindowScope): boolean {
  return eventType === "reset" || (scope === "context" && eventType === "compaction");
}

const resetMessageWindowCache = new Map<string, ResetMessageWindowCacheEntry>();
const resetMessageWindowOwners = new WeakSet<ResetMessageWindowCacheEntry["database"]>();
const MAX_RESET_MESSAGE_WINDOW_CACHE = 64;
const MAX_CACHED_UNINDEXED_CONTROLS = 4096;

type VisibleMessageRange = MessageRangeSelection & {
  logicalPosition: (position: number) => number;
};

function cacheResetMessageWindow(key: string, entry: ResetMessageWindowCacheEntry): void {
  const { database } = entry;
  if (!resetMessageWindowOwners.has(database)) {
    registerNodeSqliteDisposeCallback(sqlPublicationAnchor(database), () => {
      // Path-keyed windows must not retain closed handles or replaced database contents.
      for (const [cachedKey, cached] of resetMessageWindowCache) {
        if (cached.database === database) {
          resetMessageWindowCache.delete(cachedKey);
        }
      }
    });
    resetMessageWindowOwners.add(database);
  }
  resetMessageWindowCache.delete(key);
  resetMessageWindowCache.set(key, entry);
  pruneMapToMaxSize(resetMessageWindowCache, MAX_RESET_MESSAGE_WINDOW_CACHE);
}

/** Imported controls keep raw identity; resolve their active positions in each read snapshot. */
export function readUnindexedHistoryControls(
  projection: CurrentTranscriptProjection,
  beforeRawSeq?: number,
): readonly UnindexedHistoryControl[] {
  if (!projection.hasUnindexedPrefix) {
    return [];
  }
  const coveredThrough = Math.min(projection.state.indexedSeq, (beforeRawSeq ?? Infinity) - 1);
  const snapshot = projection.unindexedHistoryControls;
  if (snapshot && snapshot.coveredThrough >= coveredThrough) {
    return snapshot.coveredThrough === coveredThrough
      ? snapshot.rows
      : snapshot.rows.filter((row) => row.event_seq <= coveredThrough);
  }
  const key = `${projection.database.path}\0${projection.resolved.sessionId}\0unindexed-controls`;
  const cacheable = !hasUncommittedSqliteWrites(projection.database.db);
  const cached = cacheable ? resetMessageWindowCache.get(key) : undefined;
  const reusable =
    cached?.database === projection.database.db &&
    "controls" in cached &&
    cached.generation === projection.generation &&
    cached.indexedSeq <= projection.state.indexedSeq
      ? cached
      : undefined;
  const controls = [...(reusable?.controls ?? [])];
  if (!reusable || reusable.indexedSeq < coveredThrough) {
    for (const row of iterateUnindexedTranscriptNavigation(projection, {
      afterRawSeq: reusable?.indexedSeq,
      maxRawSeq: coveredThrough,
      controlsOnly: true,
    })) {
      const eventType = row.event.type;
      if (eventType === "reset" || eventType === "compaction" || eventType === "custom_message") {
        controls.push(row);
      }
    }
    if (cacheable) {
      if (controls.length <= MAX_CACHED_UNINDEXED_CONTROLS) {
        cacheResetMessageWindow(key, {
          database: projection.database.db,
          generation: projection.generation,
          indexedSeq: coveredThrough,
          controls,
        });
      } else {
        resetMessageWindowCache.delete(key);
      }
    }
  }
  const eligible = new Map(
    controls.filter((row) => row.event_seq <= coveredThrough).map((row) => [row.event_seq, row]),
  );
  const rows =
    eligible.size === 0
      ? []
      : executeSqliteQuerySync(
          projection.database.db,
          getActiveTranscriptKysely(projection.database)
            .selectFrom(
              /* kysely-allow-raw: drive indexed lookups from the requested set, not a full active-path scan to satisfy ordering. */
              sql<{
                value: number;
              }>`(SELECT CAST(value AS BIGINT) AS value FROM ${jsonArrayElements(projection.database.db, sql.val(JSON.stringify([...eligible.keys()])))})`.as(
                "requested",
              ),
            )
            .crossJoin("session_transcript_active_events as active")
            .leftJoin("transcript_event_identities as identity", (join) =>
              join
                .onRef("identity.session_id", "=", "active.session_id")
                .onRef("identity.seq", "=", "active.event_seq"),
            )
            .leftJoin("session_transcript_active_events as following", (join) =>
              join
                .onRef("following.session_id", "=", "active.session_id")
                .on((eb) =>
                  eb("following.active_position", "=", eb("active.active_position", "+", 1)),
                ),
            )
            .select([
              "active.event_seq",
              "active.active_position",
              "active.message_position",
              "following.message_position as following_message_position",
            ])
            .where("active.session_id", "=", projection.resolved.sessionId)
            .whereRef("active.event_seq", "=", "requested.value")
            .where("identity.seq", "is", null)
            .orderBy("active.active_position", "asc"),
        ).rows.map((row) => Object.assign({}, eligible.get(row.event_seq)!, row));
  projection.unindexedHistoryControls = { coveredThrough, rows };
  return rows;
}

function readLatestActiveBoundaryMetadataByType(
  projection: CurrentTranscriptProjection,
  eventType: "compaction" | "reset",
  beforeRawSeq?: number,
) {
  const preparedReset = projection.latestIndexedReset;
  const indexed =
    eventType === "reset" &&
    preparedReset !== undefined &&
    (!preparedReset || beforeRawSeq === undefined || preparedReset.seq < beforeRawSeq)
      ? (preparedReset ?? undefined)
      : executeSqliteQueryTakeFirstSync(
          projection.database.db,
          selectActiveTranscriptIdentityRows(projection.database)
            .select([
              "active.active_position",
              "identity.event_id",
              "identity.event_type",
              "identity.seq",
            ])
            .where("active.session_id", "=", projection.resolved.sessionId)
            .where("identity.event_type", "=", eventType)
            .$if(beforeRawSeq !== undefined, (query) =>
              query.where("identity.seq", "<", beforeRawSeq!),
            )
            .orderBy("identity.seq", "desc")
            .limit(1),
        );
  let unindexed: UnindexedActiveTranscriptNavigation | undefined;
  for (const row of readUnindexedHistoryControls(projection, beforeRawSeq)) {
    if (
      row.event.type === eventType &&
      (beforeRawSeq === undefined || row.event_seq < beforeRawSeq) &&
      (!unindexed || row.event_seq > unindexed.event_seq)
    ) {
      unindexed = row;
    }
  }
  return unindexed && (!indexed || unindexed.event_seq > indexed.seq)
    ? {
        active_position: unindexed.active_position,
        ...(typeof unindexed.event.id === "string" ? { event_id: unindexed.event.id } : {}),
        event_type: eventType,
        seq: unindexed.event_seq,
      }
    : indexed;
}

/** Reads the latest active-path reset row without resolving its retained tail. */
export function readLatestActiveResetBoundary(
  projection: CurrentTranscriptProjection,
  beforeRawSeq?: number,
): { active_position: number; event_id?: string; seq: number } | undefined {
  return readLatestActiveBoundaryMetadataByType(projection, "reset", beforeRawSeq);
}

export function readLatestActiveBoundaryMetadata(
  projection: CurrentTranscriptProjection,
  scope: BoundaryWindowScope,
  beforeRawSeq?: number,
) {
  const reset = readLatestActiveBoundaryMetadataByType(projection, "reset", beforeRawSeq);
  if (scope !== "context") {
    return reset;
  }
  const compaction = readLatestActiveBoundaryMetadataByType(projection, "compaction", beforeRawSeq);
  return reset && (!compaction || reset.seq > compaction.seq) ? reset : compaction;
}

function readBoundaryWindowFacts(
  projection: CurrentTranscriptProjection,
  boundary: { seq: number; active_position: number },
  scope: BoundaryWindowScope,
) {
  const row = executeSqliteQueryTakeFirstSync(
    projection.database.db,
    getActiveTranscriptKysely(projection.database)
      .selectFrom("transcript_events")
      .select([
        transcriptEventResetNavigationSql(projection.database.db).as("event_json"),
        /* kysely-allow-raw: window accounting needs original bytes, not summary or reset payloads. */
        sql<number>`${transcriptEventReadBytesSql()} + 1`.as("serialized_bytes"),
      ])
      .select((eb) =>
        eb
          .selectFrom("session_transcript_active_events")
          .select("message_position")
          .where("session_id", "=", projection.resolved.sessionId)
          .where("active_position", ">", boundary.active_position)
          .where("message_position", "is not", null)
          .orderBy("active_position", "asc")
          .limit(1)
          .as("post_boundary_message_position"),
      )
      .where("session_id", "=", projection.resolved.sessionId)
      .where("seq", "=", boundary.seq)
      .limit(1),
  );
  if (!row) {
    throw new Error("Active transcript boundary is missing");
  }
  const parsed = JSON.parse(row.event_json) as { firstKeptEntryId?: unknown; type?: unknown };
  if (!isWindowBoundary(parsed.type, scope)) {
    throw new Error("Active transcript boundary has invalid payload");
  }
  return {
    firstKeptEntryId: parsed.firstKeptEntryId,
    sizeBytes: row.serialized_bytes,
    postBoundaryMessagePosition:
      row.post_boundary_message_position ?? projection.state.activeMessageCount,
  };
}

function findLatestResetMessageWindow(
  projection: CurrentTranscriptProjection,
  scope: BoundaryWindowScope,
  beforeRawSeq?: number,
): ResetMessageWindow | null {
  const latestBoundary = readLatestActiveBoundaryMetadata(projection, scope, beforeRawSeq);
  if (!latestBoundary) {
    return null;
  }
  const boundary = readBoundaryWindowFacts(projection, latestBoundary, scope);
  let firstKeptActivePosition: number | undefined;
  const keptMessagePositions: number[] = [];
  const includesBoundary = latestBoundary.event_type === "compaction";
  let contextPrefixEventCount = includesBoundary ? 1 : 0;
  let contextPrefixSizeBytes = includesBoundary ? boundary.sizeBytes : 0;
  if (typeof boundary.firstKeptEntryId === "string") {
    const indexedFirstKept = executeSqliteQueryTakeFirstSync(
      projection.database.db,
      selectActiveTranscriptIdentityRows(projection.database)
        .select("active.active_position")
        .where("identity.session_id", "=", projection.resolved.sessionId)
        .where("identity.event_id", "=", boundary.firstKeptEntryId)
        .where("active.active_position", "<", latestBoundary.active_position),
    );
    let unindexedFirstKept: UnindexedActiveTranscriptNavigation | undefined;
    for (const row of iterateUnindexedActiveTranscriptNavigation(projection, {
      beforeActivePosition: indexedFirstKept?.active_position ?? latestBoundary.active_position,
      eventIds: [boundary.firstKeptEntryId],
      first: true,
    })) {
      if (row.event.id === boundary.firstKeptEntryId) {
        unindexedFirstKept = row;
        break;
      }
    }
    const firstKept = unindexedFirstKept ?? indexedFirstKept;
    if (firstKept && firstKept.active_position < latestBoundary.active_position) {
      firstKeptActivePosition = firstKept.active_position;
      const candidateRows = iterateSqliteQuerySync(
        projection.database.db,
        selectActiveTranscriptEventRows(projection.database)
          .select([
            "active.message_position",
            // Compaction keeps the entire tail and needs no tool-pairing metadata.
            (includesBoundary
              ? transcriptEventResetNavigationSql(projection.database.db, "event")
              : // Preserve JS-readable overdepth rows for reset tool-pairing validation.
                /* kysely-allow-raw: guarded model-navigation projection. */
                sql<string>`CASE WHEN ${jsonValid(projection.database.db, transcriptEventNavigationSql(projection.database.db, "event"))}
                  THEN ${transcriptEventModelNavigationSql(projection.database.db, "event")}
                  ELSE ${transcriptEventNavigationSql(projection.database.db, "event")} END`
            ).as("event_json"),
            /* kysely-allow-raw: raw-byte accounting stays independent of the transient projection. */
            sql<number>`${transcriptEventReadBytesSql("event")} + 1`.as("serialized_bytes"),
          ])
          .where("active.session_id", "=", projection.resolved.sessionId)
          .where("active.active_position", ">=", firstKept.active_position)
          .where("active.active_position", "<", latestBoundary.active_position)
          .where("active.message_position", "is not", null)
          .$if(scope === "context" && latestBoundary.event_type !== "reset", (query) =>
            query.where("active.context_eligible", "=", 1),
          )
          .orderBy("active.active_position", "asc"),
      );
      const candidates = [];
      for (const row of candidateRows) {
        try {
          candidates.push({
            message_position: row.message_position,
            serialized_bytes: row.serialized_bytes,
            event: JSON.parse(row.event_json) as SessionTreeEntry,
          });
        } catch {
          continue;
        }
      }
      // A compaction keeps its whole tail; a reset replays only the paired subset.
      let keptRows = candidates;
      if (latestBoundary.event_type === "reset") {
        const keptEntries = new Set(selectResetKeptEntries(candidates.map((row) => row.event)));
        keptRows = candidates.filter((row) => keptEntries.has(row.event));
      }
      contextPrefixEventCount += keptRows.length;
      contextPrefixSizeBytes += keptRows.reduce((total, row) => total + row.serialized_bytes, 0);
      // History presentation exposes user/assistant rows, while fresh-thread context
      // also retains paired tool results. The fuse stats above must cover that context.
      for (const row of keptRows) {
        if (row.message_position === null || row.event.type !== "message") {
          continue;
        }
        const role = row.event.message.role;
        if (scope !== "history" || role === "user" || role === "assistant") {
          keptMessagePositions.push(row.message_position);
        }
      }
    }
  }
  return {
    boundarySeq: latestBoundary.seq,
    boundaryType: includesBoundary ? "compaction" : "reset",
    firstKeptActivePosition,
    contextPrefixEventCount,
    keptMessagePositions,
    contextPrefixSizeBytes,
    postBoundaryMessagePosition: boundary.postBoundaryMessagePosition,
    boundaryActivePosition: latestBoundary.active_position,
  };
}

export function resolveTranscriptBoundaryWindow(
  projection: CurrentTranscriptProjection,
  scope: BoundaryWindowScope = "history",
  beforeRawSeq?: number,
): ResetMessageWindow | null {
  // Current-turn bounds and uncommitted writes need their own window.
  if (beforeRawSeq !== undefined || hasUncommittedSqliteWrites(projection.database.db)) {
    return findLatestResetMessageWindow(projection, scope, beforeRawSeq);
  }
  const key = `${projection.database.path}\0${projection.resolved.sessionId}\0${scope}`;
  const cached = resetMessageWindowCache.get(key);
  const generation = projection.generation;
  if (cached?.database === projection.database.db && "window" in cached) {
    if (cached.generation === generation && cached.indexedSeq === projection.state.indexedSeq) {
      return cached.window;
    }
    if (cached.generation === generation && cached.window) {
      const latestBoundary = readLatestActiveBoundaryMetadata(projection, scope);
      if (latestBoundary?.seq === cached.window.boundarySeq) {
        cacheResetMessageWindow(key, { ...cached, indexedSeq: projection.state.indexedSeq });
        return cached.window;
      }
    }
  }
  const window = findLatestResetMessageWindow(projection, scope);
  cacheResetMessageWindow(key, {
    database: projection.database.db,
    generation,
    indexedSeq: projection.state.indexedSeq,
    window,
  });
  return window;
}

export function resolveVisibleMessagePositions(
  projection: CurrentTranscriptProjection,
): VisibleMessagePositions {
  const window = resolveTranscriptBoundaryWindow(projection);
  if (!window) {
    return { kept: [], postStart: 0, total: projection.state.activeMessageCount };
  }
  return {
    boundaryActivePosition: window.boundaryActivePosition,
    kept: window.keptMessagePositions,
    postStart: window.postBoundaryMessagePosition,
    total:
      window.keptMessagePositions.length +
      Math.max(0, projection.state.activeMessageCount - window.postBoundaryMessagePosition),
  };
}

function selectVisibleMessageRanges(
  projection: CurrentTranscriptProjection,
  start: number,
  endExclusive: number,
) {
  const ranges: VisibleMessageRange[] = [];
  if (endExclusive <= start) {
    return ranges;
  }
  const visible = resolveVisibleMessagePositions(projection);
  const boundedStart = Math.min(Math.max(0, start), visible.total);
  const boundedEnd = Math.min(Math.max(boundedStart, endExclusive), visible.total);
  const keptEnd = Math.min(boundedEnd, visible.kept.length);
  // Byte-capped tails must reach their early exit without expanding every retained ID in SQLite.
  for (let offset = boundedStart; offset < keptEnd; offset += 500) {
    const positions = visible.kept.slice(offset, Math.min(offset + 500, keptEnd));
    const ordinals = new Map(positions.map((position, index) => [position, offset + index]));
    ranges.push({
      positions,
      logicalPosition: (position) => ordinals.get(position)!,
    });
  }
  const logicalStart = Math.max(boundedStart, visible.kept.length);
  if (boundedEnd > logicalStart) {
    const rawStart = visible.postStart + logicalStart - visible.kept.length;
    ranges.push({
      start: rawStart,
      endExclusive: rawStart + boundedEnd - logicalStart,
      logicalPosition: (position) => logicalStart + position - rawStart,
    });
  }
  return ranges;
}

export function readVisibleMessageRange(
  projection: CurrentTranscriptProjection,
  start: number,
  endExclusive: number,
  standInAboveBytes?: number,
): SessionTranscriptMessageEvent[] {
  return Array.from(iterateVisibleMessageRange(projection, start, endExclusive, standInAboveBytes));
}

export function* iterateVisibleMessageRange(
  projection: CurrentTranscriptProjection,
  start: number,
  endExclusive: number,
  /** History pages pass their stand-in bound; context reads decode every payload whole. */
  standInAboveBytes?: number,
): IterableIterator<SessionTranscriptMessageEvent> {
  for (const range of selectVisibleMessageRanges(projection, start, endExclusive)) {
    const rows =
      standInAboveBytes !== undefined
        ? iterateSqliteQuerySync(
            projection.database.db,
            selectBoundedMessagePayload(
              projection.database,
              selectMessageRows(projection.database, projection.resolved.sessionId, range),
              standInAboveBytes,
            ),
          )
        : "positions" in range
          ? iterateSqliteQuerySync(
              projection.database.db,
              selectMessagePayload(
                selectMessageRows(projection.database, projection.resolved.sessionId, range),
              ),
            )
          : getMessageRangeReaders(projection.database).messages({
              sessionId: projection.resolved.sessionId,
              start: range.start,
              endExclusive: range.endExclusive,
            });
    for (const row of rows) {
      yield parseActiveTranscriptMessageRow(row, projection);
    }
  }
}

export function hasUnindexedVisibleMessages(
  projection: CurrentTranscriptProjection,
  start: number,
  endExclusive: number,
): boolean {
  return selectVisibleMessageRanges(projection, start, endExclusive).some(
    (range) =>
      executeSqliteQueryTakeFirstSync(
        projection.database.db,
        selectMessageRows(projection.database, projection.resolved.sessionId, range)
          .leftJoin("transcript_event_identities as identity", (join) =>
            join
              .onRef("identity.session_id", "=", "active.session_id")
              .onRef("identity.seq", "=", "active.event_seq"),
          )
          .select("active.event_seq")
          .where("identity.seq", "is", null)
          .limit(1),
      ) !== undefined,
  );
}

export function* iterateRecentVisibleMessagesByRole(
  projection: CurrentTranscriptProjection,
  roles: readonly string[],
  maxBytes: number,
  endExclusive: number,
) {
  const { database, resolved } = projection;
  const validity = transcriptPredicateSql(database.db, "navigation_valid", "event");
  const role = transcriptPredicateSql(database.db, "message_role", "event");
  const pageSize = 64;
  for (let end = endExclusive; end > 0; end -= pageSize) {
    const start = Math.max(0, end - pageSize);
    for (const range of selectVisibleMessageRanges(projection, start, end).toReversed()) {
      const rows = selectMessageRows(database, resolved.sessionId, range)
        .where((eb) => eb.or([eb(role, "in", roles), eb(validity, "=", 0)]))
        .clearOrderBy()
        .orderBy("active.message_position", "desc");
      const query = selectBoundedMessagePayload(database, rows, maxBytes)
        .select(validity.as("navigation_valid"))
        .$narrowType<{ message_position: number }>();
      for (const row of iterateSqliteQuerySync(database.db, query)) {
        assertTranscriptNavigationValid(row.navigation_valid);
        yield {
          position: range.logicalPosition(row.message_position),
          event: row.oversized ? undefined : parseActiveTranscriptMessageRow(row, projection).event,
        };
      }
    }
  }
}

/** Classify oversized messages from navigation metadata without decoding their payloads. */
export function hasOversizedVisibleMessages(
  projection: CurrentTranscriptProjection,
  start: number,
  endExclusive: number,
  maxBytes: number,
  roles: readonly string[],
): boolean {
  const validity = transcriptPredicateSql(projection.database.db, "navigation_valid", "event");
  const role = transcriptPredicateSql(projection.database.db, "message_role", "event");
  return selectVisibleMessageRanges(projection, start, endExclusive).some((range) => {
    const row = executeSqliteQueryTakeFirstSync(
      projection.database.db,
      selectMessageRows(projection.database, projection.resolved.sessionId, range)
        .select(validity.as("navigation_valid"))
        .where((eb) => eb(transcriptEventReadBytesSql("event"), ">=", maxBytes))
        .where((eb) => eb.or([eb(role, "in", roles), eb(validity, "=", 0)]))
        .limit(1),
    );
    assertTranscriptNavigationValid(row?.navigation_valid);
    return row !== undefined;
  });
}

/** Byte-bounded tails can stop sizing at their first excluded predecessor. */
export function* iterateVisibleMessageMetadata(
  projection: CurrentTranscriptProjection,
  start: number,
  endExclusive: number,
  direction: "asc" | "desc" = "asc",
): IterableIterator<{
  event_seq: number;
  message_position: number;
  serialized_bytes: number;
  logicalPosition: number;
}> {
  const ranges = selectVisibleMessageRanges(projection, start, endExclusive);
  for (const range of direction === "desc" ? ranges.toReversed() : ranges) {
    const rows =
      "positions" in range
        ? iterateSqliteQuerySync(
            projection.database.db,
            selectMessageMetadata(
              selectMessageRows(projection.database, projection.resolved.sessionId, range)
                .clearOrderBy()
                .orderBy("active.message_position", direction),
            ),
          )
        : getMessageRangeReaders(projection.database)[
            direction === "desc" ? "metadataDescending" : "metadata"
          ]({
            sessionId: projection.resolved.sessionId,
            start: range.start,
            endExclusive: range.endExclusive,
          });
    for (const row of rows) {
      yield {
        event_seq: row.event_seq,
        message_position: row.message_position,
        serialized_bytes: row.serialized_bytes,
        // Position-based mapping preserves logical holes if a joined row is absent.
        logicalPosition: range.logicalPosition(row.message_position),
      };
    }
  }
}

/** Reads logical transcript bytes, reusing cached retained-tail facts after resets. */
export function readVisibleTranscriptStats(
  projection: CurrentTranscriptProjection,
): SessionTranscriptContextStats {
  if (projection.contextStats) {
    return projection.contextStats;
  }
  if (projection.contextMetadata) {
    const { eventCount, sizeBytes } = projection.contextMetadata;
    return { eventCount, sizeBytes, boundaryActivePosition: -1 };
  }
  const key = `${projection.database.path}\0${projection.resolved.sessionId}\0context`;
  const cacheable = !hasUncommittedSqliteWrites(projection.database.db);
  const cached = cacheable ? resetMessageWindowCache.get(key) : undefined;
  const stats = cached && "window" in cached ? cached.stats : undefined;
  if (
    cached?.database === projection.database.db &&
    stats &&
    stats.version.generation === projection.version.generation &&
    stats.version.rawSeq === projection.version.rawSeq &&
    stats.version.updatedAt === projection.version.updatedAt
  ) {
    return stats.value;
  }
  // Metadata-only rewrites retain generation and positions but can change retained-prefix bytes.
  const window = findLatestResetMessageWindow(projection, "context");
  const metadata = selectActiveTranscriptMetadataRows(projection.database)
    .where("active.session_id", "=", projection.resolved.sessionId)
    .where("active.context_eligible", "=", 1)
    // Same charge as transcriptEventChargesContextBytes: custom state entries are not charged.
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("transcript_events as event")
            .select("event.seq")
            .whereRef("event.session_id", "=", "active.session_id")
            .whereRef("event.seq", "=", "active.event_seq")
            .where(
              transcriptPredicateSql(projection.database.db, "navigation_type", "event"),
              "=",
              "custom",
            ),
        ),
      ),
    )
    .$if(window !== null, (query) =>
      query.where("active.active_position", ">", window!.boundaryActivePosition),
    );
  const row = executeSqliteQueryTakeFirstSync(
    projection.database.db,
    getActiveTranscriptKysely(projection.database)
      .selectFrom(metadata.as("metadata"))
      .select((eb) => [
        eb.fn.countAll<number>().as("event_count"),
        /* kysely-allow-raw: exact serialized facts already include each JSONL separator. */
        sql<number>`CAST(COALESCE(SUM(metadata.serialized_bytes), 0) AS BIGINT)`.as("size_bytes"),
      ]),
  );
  const result = Object.freeze({
    eventCount: (row?.event_count ?? 0) + (window?.contextPrefixEventCount ?? 0),
    sizeBytes: (row?.size_bytes ?? 0) + (window?.contextPrefixSizeBytes ?? 0),
    boundaryActivePosition: window?.boundaryActivePosition ?? -1,
  });
  if (cacheable) {
    cacheResetMessageWindow(key, {
      database: projection.database.db,
      generation: projection.generation,
      indexedSeq: projection.state.indexedSeq,
      window,
      stats: { version: { ...projection.version }, value: result },
    });
  }
  return result;
}
