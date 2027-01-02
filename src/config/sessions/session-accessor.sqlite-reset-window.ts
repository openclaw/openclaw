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
import { stageSqliteTransactionState } from "../../infra/sqlite-post-commit.js";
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
  selectMessageMetadataWithBoundedPayload,
  type MessageRangeSelection,
  parseActiveTranscriptMessageRow,
  selectBoundedMessagePayload,
  type CurrentTranscriptProjection,
  type SessionTranscriptMessageEvent,
} from "./session-accessor.sqlite-projection-read.js";
import { resolveSqliteKeptId } from "./session-accessor.sqlite-transcript-parent.js";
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
  unresolvedFirstKept?: true;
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

function readLatestIndexedBoundary(
  projection: CurrentTranscriptProjection,
  boundary: "reset" | "compaction" | "usage",
  beforeRawSeq?: number,
) {
  // Paging uses raw sequence fences. Usage instead covers both kinds of
  // controls and follows the order in which the selected branch sees them.
  const usage = boundary === "usage";
  return executeSqliteQueryTakeFirstSync(
    projection.database.db,
    selectActiveTranscriptIdentityRows(projection.database)
      .select([
        "active.active_position",
        "identity.event_id",
        "identity.event_type",
        "identity.seq",
      ])
      .where("identity.session_id", "=", projection.resolved.sessionId)
      .where("identity.event_type", "in", usage ? ["reset", "compaction"] : [boundary])
      .$if(beforeRawSeq !== undefined, (query) => query.where("identity.seq", "<", beforeRawSeq!))
      .orderBy(usage ? "active.active_position" : "identity.seq", "desc")
      .limit(1),
  );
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
      : readLatestIndexedBoundary(projection, eventType, beforeRawSeq);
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

// Usage resets on the active branch. A side branch may be written before its
// parent, so neither raw sequence numbers nor the latest indexed reset suffice.
export function readLatestUsageBoundaryPosition(projection: CurrentTranscriptProjection) {
  const indexed = readLatestIndexedBoundary(projection, "usage");
  const unindexed = readUnindexedHistoryControls(projection).findLast((row) =>
    isWindowBoundary(row.event.type, "context"),
  );
  return unindexed && (!indexed || unindexed.active_position > indexed.active_position)
    ? unindexed.active_position
    : indexed?.active_position;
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
  const firstKeptEntryId = boundary.firstKeptEntryId;
  if (
    typeof firstKeptEntryId === "string" &&
    (projection.hasUnindexedPrefix || firstKeptEntryId !== latestBoundary.event_id)
  ) {
    const lookup = (candidateId: string) =>
      executeSqliteQueryTakeFirstSync(
        projection.database.db,
        selectActiveTranscriptIdentityRows(projection.database)
          .select("active.active_position")
          .where("identity.session_id", "=", projection.resolved.sessionId)
          .where("identity.event_id", "=", candidateId)
          .where("active.active_position", "<", latestBoundary.active_position),
      );

    let id = firstKeptEntryId;
    let indexedFirstKept = lookup(id);
    if (!indexedFirstKept) {
      const target = resolveSqliteKeptId(projection, id, beforeRawSeq);
      if (target && target !== id) {
        id = target;
        indexedFirstKept = lookup(id);
      }
    }
    let unindexedFirstKept: UnindexedActiveTranscriptNavigation | undefined;
    for (const row of iterateUnindexedActiveTranscriptNavigation(projection, {
      beforeActivePosition: indexedFirstKept?.active_position ?? latestBoundary.active_position,
      eventIds: [id],
      first: true,
    })) {
      if (row.event.id === id) {
        unindexedFirstKept = row;
        break;
      }
    }
    const firstKept = unindexedFirstKept ?? indexedFirstKept;
    if (firstKept && firstKept.active_position < latestBoundary.active_position) {
      firstKeptActivePosition = firstKept.active_position;
      const candidateRows = iterateSqliteQuerySync(
        projection.database.db,
        selectActiveTranscriptEventRows(projection.database, "metadata")
          .select([
            "active.message_position",
            (includesBoundary
              ? transcriptEventResetNavigationSql(projection.database.db, "event")
              : /* kysely-allow-raw: guarded model-navigation projection. */ sql<string>`CASE WHEN ${jsonValid(projection.database.db, transcriptEventNavigationSql(projection.database.db, "event"))}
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
      let keptRows = candidates;
      if (latestBoundary.event_type === "reset") {
        const keptEntries = new Set(selectResetKeptEntries(candidates.map((row) => row.event)));
        keptRows = candidates.filter((row) => keptEntries.has(row.event));
      }
      contextPrefixEventCount += keptRows.length;
      contextPrefixSizeBytes += keptRows.reduce((total, row) => total + row.serialized_bytes, 0);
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
    ...(typeof firstKeptEntryId === "string" &&
    firstKeptEntryId !== latestBoundary.event_id &&
    firstKeptActivePosition === undefined
      ? { unresolvedFirstKept: true as const }
      : {}),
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
  if (beforeRawSeq !== undefined) {
    return findLatestResetMessageWindow(projection, scope, beforeRawSeq);
  }
  const uncommitted = hasUncommittedSqliteWrites(projection.database.db);
  const key = `${projection.database.path}\0${projection.resolved.sessionId}\0${scope}`;
  const cached = resetMessageWindowCache.get(key);
  const generation = projection.generation;
  if (cached?.database === projection.database.db && "window" in cached) {
    if (
      !uncommitted &&
      cached.generation === generation &&
      cached.indexedSeq === projection.state.indexedSeq
    ) {
      return cached.window;
    }
    if (cached.generation === generation && cached.window && !cached.window.unresolvedFirstKept) {
      const latestBoundary = readLatestActiveBoundaryMetadata(projection, scope);
      if (latestBoundary?.seq === cached.window.boundarySeq) {
        if (!uncommitted) {
          cacheResetMessageWindow(key, { ...cached, indexedSeq: projection.state.indexedSeq });
        }
        return cached.window;
      }
    }
  }
  const window = findLatestResetMessageWindow(projection, scope);
  const entry = {
    database: projection.database.db,
    generation,
    indexedSeq: projection.state.indexedSeq,
    window,
  };
  if (!uncommitted) {
    cacheResetMessageWindow(key, entry);
  } else {
    stageSqliteTransactionState(projection.database.db, {
      commit: () => cacheResetMessageWindow(key, entry),
    });
  }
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

export function selectVisibleMessageRanges(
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
  standInAboveBytes?: number,
): IterableIterator<SessionTranscriptMessageEvent> {
  for (const row of iterateVisibleMessageRows(projection, start, endExclusive, standInAboveBytes)) {
    yield parseActiveTranscriptMessageRow(row, projection);
  }
}

export function* iterateVisibleMessageRows(
  projection: CurrentTranscriptProjection,
  start: number,
  endExclusive: number,
  standInAboveBytes?: number,
): IterableIterator<Parameters<typeof parseActiveTranscriptMessageRow>[0]> {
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
    yield* rows;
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
        selectMessageRows(projection.database, projection.resolved.sessionId, range, "metadata")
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
      selectMessageRows(projection.database, projection.resolved.sessionId, range, "metadata")
        .select(validity.as("navigation_valid"))
        .where((eb) => eb(transcriptEventReadBytesSql("event"), ">=", maxBytes))
        .where((eb) => eb.or([eb(role, "in", roles), eb(validity, "=", 0)]))
        .limit(1),
    );
    assertTranscriptNavigationValid(row?.navigation_valid);
    return row !== undefined;
  });
}

export function* iterateVisibleMessageMetadata(
  projection: CurrentTranscriptProjection,
  start: number,
  endExclusive: number,
  direction: "asc" | "desc" = "asc",
): IterableIterator<{
  active_position: number;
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
              selectMessageRows(
                projection.database,
                projection.resolved.sessionId,
                range,
                "metadata",
              )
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
        active_position: row.active_position,
        event_seq: row.event_seq,
        message_position: row.message_position,
        serialized_bytes: row.serialized_bytes,
        logicalPosition: range.logicalPosition(row.message_position),
      };
    }
  }
}

export function* iterateBoundedVisibleMessageMetadata(
  projection: CurrentTranscriptProjection,
  start: number,
  endExclusive: number,
  maxBytes: number,
) {
  const { database, resolved } = projection;
  const maxRowBytes = Math.floor(maxBytes / (endExclusive - start));
  for (const range of selectVisibleMessageRanges(projection, start, endExclusive)) {
    const rows =
      "positions" in range
        ? iterateSqliteQuerySync(
            database.db,
            selectMessageMetadataWithBoundedPayload(
              selectMessageRows(database, resolved.sessionId, range),
              maxRowBytes,
            ),
          )
        : getMessageRangeReaders(database).boundedMetadata({
            sessionId: resolved.sessionId,
            start: range.start,
            endExclusive: range.endExclusive,
            maxBytes: maxRowBytes,
          });
    for (const row of rows) {
      yield { ...row, needsPayload: row.serialized_bytes > maxRowBytes };
    }
  }
}

export function readCachedVisibleTranscriptStats(
  database: CurrentTranscriptProjection["database"],
  sessionId: string,
  version: CurrentTranscriptProjection["version"],
): SessionTranscriptContextStats | undefined {
  if (hasUncommittedSqliteWrites(database.db)) {
    return undefined;
  }
  const cached = resetMessageWindowCache.get(`${database.path}\0${sessionId}\0context`);
  const stats = cached && "window" in cached ? cached.stats : undefined;
  if (
    cached?.database === database.db &&
    stats &&
    stats.version.generation === version.generation &&
    stats.version.rawSeq === version.rawSeq &&
    stats.version.updatedAt === version.updatedAt
  ) {
    return stats.value;
  }
  return undefined;
}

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
  const cached = readCachedVisibleTranscriptStats(
    projection.database,
    projection.resolved.sessionId,
    projection.version,
  );
  if (cached) {
    return cached;
  }
  const window = findLatestResetMessageWindow(projection, "context");
  const kysely = getActiveTranscriptKysely(projection.database);
  const aggregateStats = (useIdentityIndex: boolean) =>
    kysely
      .selectFrom(
        selectActiveTranscriptMetadataRows(projection.database)
          .where("active.session_id", "=", projection.resolved.sessionId)
          .where("active.context_eligible", "=", 1)
          .where((eb) =>
            eb.not(
              eb.exists(
                useIdentityIndex
                  ? eb
                      .selectFrom("transcript_event_identities as identity")
                      .select("identity.seq")
                      .whereRef("identity.session_id", "=", "active.session_id")
                      .where("identity.event_type", "=", "custom")
                      .whereRef("identity.seq", "=", "active.event_seq")
                  : eb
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
          )
          .as("metadata"),
      )
      .select((eb) => [
        eb.fn.countAll<number>().as("event_count"),
        /* kysely-allow-raw: exact serialized facts already include each JSONL separator. */
        sql<number>`CAST(COALESCE(SUM(metadata.serialized_bytes), 0) AS BIGINT)`.as("size_bytes"),
        eb.fn.min<number | null>("metadata.event_seq").as("min_seq"),
        eb.fn.max<number | null>("metadata.event_seq").as("max_seq"),
      ]);
  const indexed = executeSqliteQueryTakeFirstSync(
    projection.database.db,
    kysely.selectFrom(aggregateStats(true).as("stats")).select((eb) => {
      const withinIdentitySpan = eb(
        eb(eb("stats.max_seq", "-", eb.ref("stats.min_seq")), "+", 1),
        "<=",
        eb(eb.val(8), "*", eb.ref("stats.event_count")),
      );
      const identitiesInSpan = () =>
        eb
          .selectFrom("transcript_event_identities")
          .where("session_id", "=", projection.resolved.sessionId)
          .whereRef("seq", ">=", "stats.min_seq")
          .whereRef("seq", "<=", "stats.max_seq");
      return [
        "stats.event_count",
        "stats.size_bytes",
        "stats.min_seq",
        "stats.max_seq",
        eb
          .case()
          .when(withinIdentitySpan)
          .then(identitiesInSpan().select((ib) => ib.fn.countAll<number>().as("cnt")))
          .else(-1)
          .end()
          .as("ident_count"),
        eb
          .case()
          .when(withinIdentitySpan)
          .then(eb.exists(identitiesInSpan().select("seq").where("event_type", "is", null)))
          .else(eb.lit(true))
          .end()
          .as("has_null_type"),
      ];
    }),
  );
  const identitiesComplete =
    indexed != null &&
    (indexed.event_count === 0 ||
      (indexed.min_seq != null &&
        indexed.max_seq != null &&
        (indexed.ident_count ?? 0) === indexed.max_seq - indexed.min_seq + 1 &&
        !indexed.has_null_type));
  const row = identitiesComplete
    ? indexed
    : executeSqliteQueryTakeFirstSync(projection.database.db, aggregateStats(false));
  const result = Object.freeze({
    eventCount: (row?.event_count ?? 0) + (window?.contextPrefixEventCount ?? 0),
    sizeBytes: (row?.size_bytes ?? 0) + (window?.contextPrefixSizeBytes ?? 0),
    boundaryActivePosition: window?.boundaryActivePosition ?? -1,
  });
  if (!hasUncommittedSqliteWrites(projection.database.db)) {
    const key = `${projection.database.path}\0${projection.resolved.sessionId}\0context`;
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
