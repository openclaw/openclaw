import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sql, type Kysely } from "kysely";
import {
  BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
  readBackgroundResultPlacement,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import {
  collectImageOmissions,
  IMAGE_OMISSION_CUSTOM_TYPE,
  type ImageOmission,
} from "../../../packages/agent-core/src/harness/session/image-omission.js";
import { isTranscriptArtifactProvider } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import { jsonNativeFieldsValid, jsonPathValue } from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { SqliteJsonlReadBudgetExceededError } from "../../infra/sqlite-jsonl-budget-error.js";
import { currentSqliteOperationTiming } from "../../infra/sqlite-reader-lifecycle.js";
import { chunkItems } from "../../utils/chunk-items.js";
import {
  readBoundedRetentionRanges,
  transcriptPositionSet,
} from "./session-accessor.sqlite-context-navigation.js";
import type {
  SessionTranscriptBoundedActiveContext,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import {
  hasActiveTranscriptLabel,
  hasForkRowsStoredBeforeParents,
  iterateForkCustomRows,
  iterateUnindexedForkRows,
  readLastCompletedForkCut,
} from "./session-accessor.sqlite-parent-fork-read.js";
import {
  getActiveTranscriptKysely,
  withBorrowedProjectionSnapshot,
  selectActiveTranscriptIdentityRows,
  selectActiveTranscriptMetadataRows,
  type ActiveTranscriptDatabase,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import {
  readUnindexedHistoryControls,
  resolveTranscriptBoundaryWindow,
} from "./session-accessor.sqlite-reset-window.js";
import { readSessionActorTransactionState } from "./session-actor-transaction.js";
import { fitBackgroundResultDependencies } from "./session-background-result-dependencies.js";
import {
  normalizeBoundedContextLimits,
  selectBoundedContextRows,
} from "./session-bounded-context-selection.js";
import { readCacheTtlProjectionPrefix } from "./session-cache-ttl-prefix.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import type { SessionTranscriptContextSelection } from "./session-history-read.types.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import type { HeldTranscriptEntries } from "./session-transcript-hydration.types.js";
import { transcriptEventHeaderReadBytesSql } from "./session-transcript-read-bytes.js";
import { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import {
  readTranscriptPayload,
  transcriptEventDependencyNavigationSql,
  transcriptEventModelNavigationSql,
  transcriptEventResetNavigationSql,
  transcriptPredicateSql,
} from "./transcript-payload.js";
import { assertTranscriptNavigationValid } from "./transcript-predicate-fields.js";
import { readTranscriptInOrder } from "./transcript-v2-ranges.js";

const MAX_OLDER_CUSTOM_ENTRIES = 10_000;

function readUnindexedLogicalParents(
  projection: CurrentTranscriptProjection,
  contextSequences: number[],
  payloads: Map<number, TranscriptEvent>,
): Map<string, string | null> {
  const parents = new Map<string, string | null>();
  if (contextSequences.length === 0) {
    return parents;
  }
  const rows = executeSqliteQuerySync(
    projection.database.db,
    getActiveTranscriptKysely(projection.database)
      .selectFrom("session_transcript_active_events as active")
      .leftJoin("session_transcript_active_events as previous", (join) =>
        join
          .onRef("previous.session_id", "=", "active.session_id")
          .on((eb) => eb("previous.active_position", "=", eb("active.active_position", "-", 1))),
      )
      .leftJoin("transcript_events as parent", (join) =>
        join
          .onRef("parent.session_id", "=", "previous.session_id")
          .onRef("parent.seq", "=", "previous.event_seq"),
      )
      .select((eb) => [
        "active.event_seq",
        "previous.event_seq as parent_seq",
        eb.fn
          .coalesce(
            transcriptEventResetNavigationSql(projection.database.db, "parent"),
            eb.val("null"),
          )
          .as("parent_json"),
      ])
      .where("active.session_id", "=", projection.resolved.sessionId)
      .where("active.event_seq", "in", transcriptPositionSet(projection, contextSequences)),
  ).rows;
  for (const row of rows) {
    const entry = asOptionalRecord(payloads.get(row.event_seq));
    if (typeof entry?.id !== "string") {
      continue;
    }
    const parent =
      row.parent_seq === null ? undefined : asOptionalRecord(JSON.parse(row.parent_json));
    parents.set(entry.id, typeof parent?.id === "string" ? parent.id : null);
  }
  return parents;
}

function readOmittedImageBytes(
  projection: CurrentTranscriptProjection,
  omissions: ReadonlyMap<string, ImageOmission>,
): Map<number, number> {
  const bytes = new Map<number, number>();
  for (const ids of chunkItems([...omissions.keys()], 500)) {
    for (const row of iterateSqliteQuerySync(
      projection.database.db,
      selectActiveTranscriptIdentityRows(projection.database)
        .select(["identity.seq", "identity.event_id"])
        .where("identity.session_id", "=", projection.resolved.sessionId)
        .where("identity.event_id", "in", ids),
    )) {
      bytes.set(row.seq, omissions.get(row.event_id)!.savedBytes);
    }
  }
  return bytes;
}

function* withoutOmittedImageBytes<T extends { event_seq: number; serialized_bytes: number }>(
  rows: Iterable<T>,
  omitted: ReadonlyMap<number, number>,
): Generator<T & { omitted_image_bytes?: number }> {
  for (const row of rows) {
    const saved = omitted.get(row.event_seq);
    yield saved === undefined
      ? row
      : {
          ...row,
          serialized_bytes: Math.max(0, row.serialized_bytes - saved),
          omitted_image_bytes: saved,
        };
  }
}

function createHeldSequenceLookup(
  held: HeldTranscriptEntries | undefined,
  projection: CurrentTranscriptProjection,
): ((seq: number) => boolean) | undefined {
  if (
    !held?.ranges.length ||
    projection.hasUnindexedPrefix ||
    !sameSessionTranscriptContextVersion(held.version, projection.version)
  ) {
    return undefined;
  }
  const sequences = new Set<number>();
  for (const [first, last] of held.ranges) {
    for (let seq = first; seq <= last; seq++) {
      sequences.add(seq);
    }
  }
  return (seq) => sequences.has(seq);
}

function readIndexedLogicalParents(
  projection: CurrentTranscriptProjection,
  contextSequences: number[],
  onEntry?: (seq: number, entry: { id: string; parentId: string | null; type?: string }) => unknown,
): Map<string, string | null> {
  const actor = readSessionActorTransactionState(projection.database, projection.resolved);
  if (actor?.transcript.complete) {
    const idsByPosition = new Map<number, string>();
    for (const identity of actor.transcript.identities.values()) {
      const active = actor.transcript.active.get(identity.seq);
      if (active) {
        idsByPosition.set(active.active_position, identity.event_id);
      }
    }
    const parents = new Map<string, string | null>();
    for (const seq of contextSequences) {
      const active = actor.transcript.active.get(seq);
      if (!active) {
        continue;
      }
      const id = idsByPosition.get(active.active_position);
      if (id !== undefined) {
        parents.set(id, idsByPosition.get(active.active_position - 1) ?? null);
      }
    }
    return parents;
  }
  return new Map(
    (contextSequences.length === 0
      ? []
      : executeSqliteQuerySync(
          projection.database.db,
          getActiveTranscriptKysely(projection.database)
            .selectFrom("session_transcript_active_events as active")
            .innerJoin("transcript_event_identities as entry", (join) =>
              join
                .onRef("entry.session_id", "=", "active.session_id")
                .onRef("entry.seq", "=", "active.event_seq"),
            )
            .leftJoin("session_transcript_active_events as previous", (join) =>
              join
                .onRef("previous.session_id", "=", "active.session_id")
                .on((eb) =>
                  eb("previous.active_position", "=", eb("active.active_position", "-", 1)),
                ),
            )
            .leftJoin("transcript_event_identities as parent", (join) =>
              join
                .onRef("parent.session_id", "=", "previous.session_id")
                .onRef("parent.seq", "=", "previous.event_seq"),
            )
            .select(["entry.event_id", "parent.event_id as parent_id"])
            .$if(onEntry !== undefined, (query) =>
              query.select([
                "entry.seq",
                "entry.event_type",
                "entry.parent_id as stored_parent_id",
              ]),
            )
            .where("active.session_id", "=", projection.resolved.sessionId)
            .where("active.event_seq", "in", transcriptPositionSet(projection, contextSequences)),
        ).rows
    ).map((row) => {
      if (onEntry && row.seq !== undefined) {
        onEntry(row.seq, {
          id: row.event_id,
          parentId: row.stored_parent_id ?? null,
          type: row.event_type ?? undefined,
        });
      }
      return [row.event_id, row.parent_id];
    }),
  );
}

export type SessionTranscriptActiveContextReadOptions = SessionTranscriptContextSelection & {
  maxMaterializedBytes?: number;
  carryCustomEntries?: boolean;
  threadFork?: boolean;
  onOlderOmitted?: (omitted: { reason: string; bytes: number }) => void;
  ignoreReadFence?: boolean;
  held?: HeldTranscriptEntries;
  onEntry?: (event: TranscriptEvent, row: { rawSeq: number; serializedBytes: number }) => void;
  onRead?: (
    projection: CurrentTranscriptProjection,
    rows: Array<{ rawSeq: number; serializedBytes: number }>,
    messagePresence: true | undefined,
  ) => void;
};

export function readSessionTranscriptCompactionPlanInTransaction(
  database: CurrentTranscriptProjection["database"],
  resolved: CurrentTranscriptProjection["resolved"],
  options: SessionTranscriptActiveContextReadOptions,
): Omit<SessionTranscriptBoundedActiveContext, "events"> {
  const read = createSessionTranscriptActiveContextReader(options, false);
  const { events: _events, ...metadata } = withBorrowedProjectionSnapshot(database, resolved, read);
  return metadata;
}

export function createSessionTranscriptActiveContextReader(
  options: SessionTranscriptActiveContextReadOptions,
  materializeEvents: boolean,
): (projection: CurrentTranscriptProjection) => SessionTranscriptBoundedActiveContext {
  const limits = normalizeBoundedContextLimits(options);
  const forkFrom = "compaction" in options ? options.forkFrom : undefined;
  return (projection: CurrentTranscriptProjection): SessionTranscriptBoundedActiveContext => {
    const selectedBefore = options.beforeRawSeq;
    const readFence =
      options.ignoreReadFence || selectedBefore !== undefined
        ? undefined
        : resolveSqliteSessionTranscriptReadFence({
            database: projection.database,
            ...projection.resolved,
          });
    const requiresFullFork =
      forkFrom !== undefined &&
      ((options.threadFork &&
        (projection.hasUnindexedPrefix || projection.state.leafEventId === null)) ||
        hasForkRowsStoredBeforeParents(projection));
    const fence: { beforeRawSeq: number; leafId?: string | null } | undefined =
      (forkFrom === "last-completed" && !requiresFullFork
        ? readLastCompletedForkCut(projection, readFence?.beforeRawSeq)
        : undefined) ??
      (readFence && {
        beforeRawSeq: readFence.beforeRawSeq,
        leafId: readFence.admission.effectiveParentId,
      }) ??
      (selectedBefore === undefined ? undefined : { beforeRawSeq: selectedBefore });
    const consume = (
      rows: Array<{ rawSeq: number; serializedBytes: number }>,
      messagePresence?: true,
    ) => {
      const consumed = options.onRead?.(projection, rows, messagePresence);
      if (isPromiseLike(consumed)) {
        void Promise.resolve(consumed).catch(() => {});
        throw new Error("Transcript snapshot consumers must remain synchronous");
      }
    };
    const emptySnapshot = (fullFork: boolean): SessionTranscriptBoundedActiveContext => {
      const activeLeafEntryId = fence ? (fence.leafId ?? null) : projection.state.leafEventId;
      consume([]);
      return {
        version: projection.version,
        activeLeafEntryId,
        opaqueParents: activeLeafEntryId ? new Map([[activeLeafEntryId, null]]) : new Map(),
        parents: new Map(),
        firstKeptRanges: new Map(),
        persistedSuffixStartSeq: 0,
        boundaryCount: 0,
        events: [],
        cacheTtlProjectionPrefixes: [],
        serializedBytes: 0,
        totalEvents: 0,
        transcriptMutationAt: projection.version.updatedAt,
        truncated: false,
        ...(fullFork
          ? { requiresFullFork: true as const }
          : !fence
            ? { completeActivePath: true as const }
            : {}),
      };
    };
    if (requiresFullFork || projection.version.rawSeq === null) {
      return emptySnapshot(requiresFullFork);
    }
    const db = getActiveTranscriptKysely(projection.database);
    const covered = limits ? projection.contextMetadata : undefined;
    const [header] = covered
      ? [covered.header]
      : readTranscriptInOrder(
          projection.database.db,
          projection.resolved.sessionId,
          { by: "sequence", limit: 1 },
          (stored: Kysely<ActiveTranscriptDatabase>, { ownerId, first, last }) =>
            stored
              .selectFrom("transcript_events")
              .where("session_id", "=", ownerId)
              .where("seq", ">=", first)
              .where("seq", "<=", last)
              .select([
                "seq",
                transcriptPredicateSql(projection.database.db, "navigation_valid").as(
                  "navigation_valid",
                ),
                /* kysely-allow-raw: reject an oversized header before acquiring its JSON payload. */
                sql<number>`${transcriptEventHeaderReadBytesSql()} + 1`.as("serialized_bytes"),
              ])
              .where((eb) =>
                eb.or([
                  eb(
                    transcriptPredicateSql(projection.database.db, "navigation_type"),
                    "=",
                    "session",
                  ),
                  eb(transcriptPredicateSql(projection.database.db, "navigation_valid"), "=", 0),
                ]),
              )
              .orderBy("seq", "asc"),
        );
    assertTranscriptNavigationValid(header?.navigation_valid);
    const headerBytes = header?.serialized_bytes ?? 0;
    const window = covered
      ? undefined
      : resolveTranscriptBoundaryWindow(projection, "context", fence?.beforeRawSeq);
    const retained =
      !limits && window?.boundaryType === "compaction" ? [] : (window?.keptMessagePositions ?? []);
    const retainedPositions = limits ? retained.slice(-(limits.maxEvents + 1)) : retained;
    const startPosition =
      window?.boundaryType === "compaction"
        ? (window.firstKeptActivePosition ?? window.boundaryActivePosition)
        : window?.boundaryActivePosition;
    let boundary = covered
      ? undefined
      : executeSqliteQueryTakeFirstSync(
          projection.database.db,
          db
            .selectFrom(
              selectActiveTranscriptIdentityRows(projection.database)
                .select((eb) => [
                  "active.active_position",
                  "identity.seq",
                  eb.fn.count<number>("identity.seq").over().as("boundary_count"),
                ])
                .where("identity.session_id", "=", projection.resolved.sessionId)
                .where("identity.event_type", "in", ["compaction", "reset"])
                .$if(fence !== undefined, (query) =>
                  query.where("identity.seq", "<", fence!.beforeRawSeq),
                )
                .orderBy("active.active_position", "desc")
                .limit(1)
                .as("boundary"),
            )
            .crossJoin("transcript_events as event")
            .where("event.session_id", "=", projection.resolved.sessionId)
            .whereRef("event.seq", "=", "boundary.seq")
            .select([
              "boundary.active_position",
              "boundary.seq",
              "boundary.boundary_count",
              /* kysely-allow-raw: count boundaries without carrying payloads through the window query. */
              sql<number>`${transcriptEventHeaderReadBytesSql("event")} + 1`.as("serialized_bytes"),
            ]),
        );
    let boundaryCount = boundary?.boundary_count ?? 0;
    if (!covered && projection.hasUnindexedPrefix) {
      for (const row of readUnindexedHistoryControls(projection, fence?.beforeRawSeq)) {
        if (
          (row.event.type !== "compaction" && row.event.type !== "reset") ||
          (fence !== undefined && row.event_seq >= fence.beforeRawSeq)
        ) {
          continue;
        }
        boundaryCount += 1;
        if (!boundary || row.active_position > boundary.active_position) {
          boundary = {
            active_position: row.active_position,
            seq: row.event_seq,
            serialized_bytes: row.serialized_bytes,
            boundary_count: boundaryCount,
          };
        }
      }
    }
    if (forkFrom !== undefined && !boundary) {
      return emptySnapshot(true);
    }
    const activeMetadata = selectActiveTranscriptMetadataRows(projection.database);
    const checkpointNavigation =
      /* kysely-allow-raw: fixed stored-facts navigation column joined by the metadata query. */ sql.ref<string>(
        "facts.dependency_navigation_json",
      );
    const checkpointField = (path: string) =>
      jsonPathValue(projection.database.db, checkpointNavigation, sql.lit(path));
    const promptCheckpoint = /* kysely-allow-raw: stored dependency navigation classifies checkpoints without payload reads. */ sql<
      string | null
    >`CASE WHEN ${isPostgresSqlConnection(projection.database.db) ? jsonNativeFieldsValid(projection.database.db, checkpointNavigation) : sql.lit(1)}
      THEN CASE WHEN ${checkpointField("$.customType")} = 'openclaw.system-prompt'
        AND ${checkpointField("$.data.restart")}
          <> ${jsonPathValue(projection.database.db, sql.lit('{"value":true}'), sql.lit("$.value"))}
      THEN ${checkpointNavigation} END END`;
    const dependencyNavigation =
      /* kysely-allow-raw: fixed materialized navigation column shared by dependency predicates. */ sql.ref<string>(
        "dependency.navigation_json",
      );
    const postgres = isPostgresSqlConnection(projection.database.db);
    const dependencyNative = jsonNativeFieldsValid(projection.database.db, dependencyNavigation);
    const dependencyField = <T = string | null>(path: string) => {
      const value = jsonPathValue<T>(projection.database.db, dependencyNavigation, sql.val(path));
      return postgres
        ? /* kysely-allow-raw: CASE fences native decoding of escapes JSONB rejects. */ sql<T>`CASE WHEN ${dependencyNative} THEN ${value} END`
        : value;
    };
    const dependencyCandidates = Array.from(
      iterateSqliteQuerySync(
        projection.database.db,
        db
          .with(
            (cte) => cte("dependency").materialized(),
            () =>
              activeMetadata
                .select((eb) => [
                  "active.context_eligible",
                  /* kysely-allow-raw: covered facts never read payload navigation; legacy rows retain the exact guarded projection. */
                  sql<string>`CASE WHEN facts.seq IS NOT NULL THEN facts.dependency_navigation_json ELSE ${eb
                    .selectFrom("transcript_events as event")
                    .select(
                      transcriptEventDependencyNavigationSql(
                        projection.database.db,
                        eb.ref("active.context_eligible"),
                      ).as("navigation_json"),
                    )
                    .whereRef("event.session_id", "=", "active.session_id")
                    .whereRef("event.seq", "=", "active.event_seq")} END`.as("navigation_json"),
                ])
                .where("active.session_id", "=", projection.resolved.sessionId)
                .where((eb) => {
                  const indexed = eb
                    .selectFrom("transcript_event_identities as indexed")
                    .select("indexed.seq")
                    .where("indexed.session_id", "=", projection.resolved.sessionId)
                    .whereRef("indexed.seq", "=", "active.event_seq")
                    .where("indexed.event_id", "is not", null)
                    .where("indexed.event_type", "not in", ["custom", "reset", "branch_summary"]);
                  return eb
                    .case()
                    .when("facts.dependency_navigation_json", "=", "{}")
                    .then(false)
                    .when("active.context_eligible", "=", 0)
                    .then(true)
                    .else(eb.not(eb.exists(indexed)))
                    .end();
                })
                .$if(fence !== undefined, (query) =>
                  query.where("active.event_seq", "<", fence!.beforeRawSeq),
                ),
          )
          .selectFrom("dependency")
          .select(["active_position", "event_seq", "navigation_json", "serialized_bytes"])
          .where((eb) =>
            eb.or([
              ...(postgres ? [eb.not(dependencyNative)] : []),
              eb.and([
                eb("context_eligible", "=", 0),
                eb(
                  dependencyField<string | number>("$.message.excludeFromContext"),
                  "=",
                  jsonPathValue<string | number>(
                    projection.database.db,
                    sql.lit('{"value":true}'),
                    sql.lit("$.value"),
                  ),
                ),
                eb(dependencyField("$.type"), "=", "message"),
                eb(dependencyField("$.message.role"), "=", "assistant"),
                eb(dependencyField("$.message.provider"), "=", "openclaw"),
                eb(dependencyField("$.message.model"), "=", "automation-result"),
                eb(dependencyField("$.message.openclawModelPlacement"), "=", "pending"),
              ]),
              eb.and([
                eb(dependencyField("$.type"), "=", "custom"),
                eb(dependencyField("$.customType"), "in", [
                  BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
                  IMAGE_OMISSION_CUSTOM_TYPE,
                ]),
              ]),
              eb(dependencyField("$.type"), "in", ["reset", "branch_summary"]),
            ]),
          )
          .orderBy("active_position", "asc"),
      ),
      (row) => ({
        seq: row.event_seq,
        activePosition: row.active_position,
        serialized_bytes: row.serialized_bytes,
        event: JSON.parse(row.navigation_json) as unknown,
      }),
    );
    const omittedImageBytes = readOmittedImageBytes(
      projection,
      collectImageOmissions(dependencyCandidates.map((row) => row.event)),
    );
    const boundarySeq = boundary?.seq;
    const metadata = readTranscriptInOrder(
      projection.database.db,
      projection.resolved.sessionId,
      { by: "position", descending: true, limit: limits && limits.maxEvents + 1 },
      (stored: Kysely<ActiveTranscriptDatabase>, { ownerId, first, last }) =>
        selectActiveTranscriptMetadataRows(projection.database, stored)
          .select(["active.message_position", promptCheckpoint.as("prompt_checkpoint")])
          .where("active.session_id", "=", ownerId)
          .where("active.active_position", ">=", first)
          .where("active.active_position", "<=", last)
          .$if(fence !== undefined, (query) =>
            query.where("active.event_seq", "<", fence!.beforeRawSeq),
          )
          .where((eb) => {
            const eligible = eb.and([
              ...(forkFrom ? [] : [eb("active.context_eligible", "=", 1)]),
              ...(!limits && startPosition !== undefined
                ? [eb("active.active_position", ">=", startPosition)]
                : []),
            ]);
            return retainedPositions.length > 0
              ? eb.or([
                  eligible,
                  eb(
                    "active.message_position",
                    "in",
                    transcriptPositionSet(projection, retainedPositions),
                  ),
                ])
              : eligible;
          })
          .orderBy("active.active_position", "desc"),
    );
    const selection = selectBoundedContextRows(
      withoutOmittedImageBytes(metadata, omittedImageBytes),
      headerBytes,
      limits,
      boundary && {
        serialized_bytes: boundary.serialized_bytes,
        matches: (row) => row.event_seq === boundarySeq,
      },
    );
    const { selectedRows, skippedRows, boundaryReserved } = selection;
    const timing = currentSqliteOperationTiming();
    if (timing) {
      timing.hydrationActiveEvents = projection.state.activeEventCount;
      timing.hydrationMetadataRows = selectedRows.length + Number(selection.truncated);
      timing.hydrationMetadataLimit = limits ? limits.maxEvents + 1 : undefined;
      timing.hydrationExhausted = limits ? Number(!selection.truncated) : undefined;
      timing.hydrationDependencyRows = undefined;
    }
    let { truncated } = selection;
    const candidateSequences = selectedRows.map((row) => row.event_seq);
    candidateSequences.sort((left, right) => left - right);
    let injectedBoundarySeq: number | undefined;
    if (boundary && !candidateSequences.includes(boundary.seq)) {
      if (!limits || boundaryReserved) {
        injectedBoundarySeq = boundary.seq;
        candidateSequences.unshift(boundary.seq);
      } else {
        truncated = true;
      }
    }
    const selectedBySeq = new Map(selectedRows.map((row) => [row.event_seq, row]));
    if (timing) {
      timing.hydrationDependencyRows = dependencyCandidates.length;
    }
    const settings: Array<{ seq: number; serialized_bytes: number; active_position?: number }> = [];
    if (limits || forkFrom) {
      for (const type of [
        "model_change",
        "thinking_level_change",
        ...(options.threadFork ? ["session_info"] : []),
      ]) {
        const rows =
          forkFrom && projection.hasUnindexedPrefix
            ? iterateUnindexedForkRows(projection, type, fence?.beforeRawSeq)
            : iterateSqliteQuerySync(
                projection.database.db,
                selectActiveTranscriptIdentityRows(projection.database)
                  .innerJoin("transcript_events as event", (join) =>
                    join
                      .onRef("event.session_id", "=", "identity.session_id")
                      .onRef("event.seq", "=", "identity.seq"),
                  )
                  .select([
                    "identity.seq",
                    "active.active_position",
                    transcriptEventHeaderReadBytesSql("event").as("serialized_bytes"),
                    transcriptEventModelNavigationSql(projection.database.db, "event").as(
                      "navigation_json",
                    ),
                  ])
                  .where("identity.session_id", "=", projection.resolved.sessionId)
                  .where("identity.event_type", "=", type)
                  .$if(fence !== undefined, (query) =>
                    query.where("identity.seq", "<", fence!.beforeRawSeq),
                  )
                  .orderBy("active.active_position", "desc"),
              );
        for (const row of rows) {
          const entry: unknown = JSON.parse(row.navigation_json);
          if (
            !isIndexedSessionEntry(entry) ||
            (entry.type === "model_change" && isTranscriptArtifactProvider(entry.provider))
          ) {
            continue;
          }
          settings.push({
            seq: row.seq,
            serialized_bytes: row.serialized_bytes + 1,
            ...("active_position" in row ? { active_position: row.active_position } : {}),
          });
          break;
        }
      }
    }
    const carryAll = options.carryCustomEntries && !projection.hasUnindexedPrefix;
    const readCustomRows = (all?: boolean, older?: { beforePosition: number; limit: number }) =>
      forkFrom ? [...iterateForkCustomRows(projection, fence?.beforeRawSeq, all, older)] : [];
    const customRows = readCustomRows(carryAll && options.threadFork);
    const olderRows =
      carryAll && !options.threadFork && startPosition !== undefined
        ? readCustomRows(true, {
            beforePosition: startPosition,
            limit: MAX_OLDER_CUSTOM_ENTRIES + 1,
          })
        : [];
    const firstKeptPosition =
      forkFrom && window?.boundaryType === "reset" ? window.firstKeptActivePosition : undefined;
    const retainedPlacements =
      window && firstKeptPosition !== undefined
        ? dependencyCandidates.filter(
            (row) =>
              row.activePosition >= firstKeptPosition &&
              row.activePosition < window.boundaryActivePosition &&
              readBackgroundResultPlacement(row.event),
          )
        : [];
    const fit = (custom: Iterable<(typeof settings)[number]>) =>
      fitBackgroundResultDependencies(
        [
          ...candidateSequences.map((seq) => ({
            seq,
            serialized_bytes:
              seq === boundary?.seq
                ? boundary.serialized_bytes
                : selectedBySeq.get(seq)!.serialized_bytes,
          })),
          ...retainedPlacements,
        ],
        dependencyCandidates,
        headerBytes,
        limits?.maxBytes,
        boundaryReserved ? boundary?.seq : undefined,
        [...settings, ...custom],
      );
    const countLoadedBytes = ({ rows, serializedBytes: bytes }: ReturnType<typeof fit>) =>
      rows.reduce((total, row) => total + (omittedImageBytes.get(row.seq) ?? 0), bytes);
    let fitted = fit([...customRows, ...olderRows]);
    const tooMany = olderRows.length > MAX_OLDER_CUSTOM_ENTRIES;
    if (
      tooMany ||
      (olderRows.length > 0 &&
        countLoadedBytes(fitted) > (options.maxMaterializedBytes ?? Infinity))
    ) {
      const reason = tooMany ? "over 10,000 entries" : "over 16 MiB";
      options.onOlderOmitted?.({ reason, bytes: countLoadedBytes(fitted) });
      fitted = fit(customRows);
    }
    const contextStart = window?.firstKeptActivePosition ?? window?.boundaryActivePosition ?? 0;
    const dependencySequences = new Set(dependencyCandidates.map((row) => row.seq));
    const isReplaced = ({ seq }: { seq: number }) => {
      const row = selectedBySeq.get(seq);
      return (
        row !== undefined &&
        row.message_position !== null &&
        row.active_position < contextStart &&
        !dependencySequences.has(seq)
      );
    };
    const mayOmitReplaced =
      options.omitReplacedMessages &&
      (selection.truncated || fitted.truncated) &&
      !projection.hasUnindexedPrefix &&
      fitted.rows.some(isReplaced) &&
      !hasActiveTranscriptLabel(projection);
    const replies =
      mayOmitReplaced && window?.boundaryType === "compaction"
        ? readTranscriptInOrder(
            projection.database.db,
            projection.resolved.sessionId,
            { by: "position", descending: true },
            (stored: Kysely<ActiveTranscriptDatabase>, { ownerId, first, last }) =>
              stored
                .selectFrom("session_transcript_active_events as active")
                .crossJoin("transcript_events as event")
                .whereRef("event.session_id", "=", "active.session_id")
                .whereRef("event.seq", "=", "active.event_seq")
                .select([
                  "active.event_seq",
                  transcriptEventModelNavigationSql(projection.database.db, "event").as(
                    "navigation_json",
                  ),
                ])
                .where("active.session_id", "=", ownerId)
                .where(
                  "active.active_position",
                  ">=",
                  Math.max(first, selectedRows.at(-1)!.active_position),
                )
                .where("active.active_position", "<=", last)
                .where(
                  transcriptPredicateSql(projection.database.db, "message_role", "event"),
                  "=",
                  "assistant",
                )
                .orderBy("active.active_position", "desc"),
          )
        : [];
    let latestReplySeq: number | undefined;
    for (const row of replies) {
      const message = asOptionalRecord(asOptionalRecord(JSON.parse(row.navigation_json))?.message);
      if (selectedBySeq.has(row.event_seq) && !isTranscriptArtifactProvider(message?.provider)) {
        latestReplySeq = row.event_seq;
        break;
      }
    }
    const omitsReplaced =
      mayOmitReplaced &&
      fitted.rows.some((row) => row.seq !== latestReplySeq && isReplaced(row)) &&
      !hasForkRowsStoredBeforeParents(projection);
    const contextRows = omitsReplaced
      ? fitted.rows.filter((row) => row.seq === latestReplySeq || !isReplaced(row))
      : fitted.rows;
    const contextSequences = contextRows.map((row) => row.seq);
    const serializedBytes = contextRows.reduce(
      (total, row) => total + row.serialized_bytes,
      headerBytes,
    );
    if (
      materializeEvents &&
      options.maxMaterializedBytes !== undefined &&
      countLoadedBytes(fitted) > options.maxMaterializedBytes
    ) {
      throw new SqliteJsonlReadBudgetExceededError(
        "Session transcript exceeds the materialized preparation byte limit",
      );
    }
    truncated ||= fitted.truncated;
    if (injectedBoundarySeq !== undefined && !contextSequences.includes(injectedBoundarySeq)) {
      injectedBoundarySeq = undefined;
    }
    const isHeld = materializeEvents
      ? createHeldSequenceLookup(options.held, projection)
      : undefined;
    const heldEntries = new Map<number, TranscriptEvent>();
    let indexedParents: Map<string, string | null> | undefined;
    if (isHeld) {
      const identities = new Map<number, TranscriptEvent>();
      indexedParents = readIndexedLogicalParents(projection, contextSequences, (seq, entry) =>
        identities.set(seq, entry),
      );
      const anchorSeq = selectedRows.findLast((row) => identities.has(row.event_seq))?.event_seq;
      for (const [seq, entry] of identities) {
        if (seq !== anchorSeq && isHeld(seq)) {
          heldEntries.set(seq, entry);
        }
      }
    }
    const missingSequences = contextSequences.filter((seq) => !heldEntries.has(seq));
    const payloadSequences = header ? [header.seq, ...missingSequences] : missingSequences;
    const sizes = new Map(contextRows.map((row) => [row.seq, row.serialized_bytes]));
    if (header) {
      sizes.set(header.seq, headerBytes);
    }
    const payloads = new Map(heldEntries);
    let firstSelected: (typeof selectedRows)[number] | undefined;
    let anchorEntry: Record<string, unknown> | undefined;
    let injectedEntry: Record<string, unknown> | undefined;
    if (payloadSequences.length > 0) {
      for (const row of iterateSqliteQuerySync(
        projection.database.db,
        db
          .selectFrom("transcript_events")
          .where("session_id", "=", projection.resolved.sessionId)
          .select(["seq", "event_json", "event_zstd", "event_utf8_bytes"])
          .where("seq", "in", transcriptPositionSet(projection, payloadSequences)),
      )) {
        const event: TranscriptEvent = JSON.parse(readTranscriptPayload(row));
        if (options.onEntry) {
          const rowBytes = sizes.get(row.seq);
          if (rowBytes === undefined) {
            throw new Error("Selected transcript row has no recorded payload size");
          }
          const consumed = options.onEntry(event, { rawSeq: row.seq, serializedBytes: rowBytes });
          if (isPromiseLike(consumed)) {
            void Promise.resolve(consumed).catch(() => {});
            throw new Error("Transcript snapshot consumers must remain synchronous");
          }
        }
        const entry = asOptionalRecord(event);
        const selected = selectedBySeq.get(row.seq);
        if (
          selected &&
          typeof entry?.id === "string" &&
          (!firstSelected || selected.active_position < firstSelected.active_position)
        ) {
          firstSelected = selected;
          anchorEntry = entry;
        }
        if (row.seq === injectedBoundarySeq) {
          injectedEntry = entry;
        }
        payloads.set(
          row.seq,
          materializeEvents
            ? event
            : entry
              ? {
                  type: typeof entry.type === "string" ? entry.type : undefined,
                  ...("id" in entry
                    ? { id: typeof entry.id === "string" ? entry.id : undefined }
                    : {}),
                  ...("parentId" in entry
                    ? { parentId: typeof entry.parentId === "string" ? entry.parentId : null }
                    : {}),
                  firstKeptEntryId:
                    typeof entry.firstKeptEntryId === "string" ? entry.firstKeptEntryId : undefined,
                }
              : undefined,
        );
      }
    }
    const parents = projection.hasUnindexedPrefix
      ? readUnindexedLogicalParents(projection, contextSequences, payloads)
      : (indexedParents ?? readIndexedLogicalParents(projection, contextSequences));
    const events: TranscriptEvent[] =
      materializeEvents && header ? [payloads.get(header.seq)!] : [];
    const rows = contextSequences.map((seq) => ({ event: payloads.get(seq)!, seq }));
    const opaqueParents = new Map<string, string | null>();
    let previousId: unknown;
    for (const { event, seq } of rows) {
      const entry = asOptionalRecord(event);
      if (seq === injectedBoundarySeq) {
        previousId = entry?.id;
      } else if (entry && "id" in entry && "parentId" in entry) {
        if (
          typeof previousId === "string" &&
          typeof entry.parentId === "string" &&
          entry.parentId !== previousId
        ) {
          opaqueParents.set(entry.parentId, previousId);
        }
        const activeParent = omitsReplaced && parents.get(String(entry.id));
        if (activeParent && typeof previousId === "string" && activeParent !== previousId) {
          opaqueParents.set(activeParent, previousId);
        }
        previousId = entry.id;
      }
      if (materializeEvents) {
        events.push(heldEntries.has(seq) ? undefined : event);
      }
    }

    const anchors = [
      ...(boundary && isIndexedSessionEntry(injectedEntry) && injectedEntry.type === "compaction"
        ? [{ activePosition: boundary.active_position, id: injectedEntry.id, entry: injectedEntry }]
        : []),
      ...(firstSelected && typeof anchorEntry?.id === "string"
        ? [
            {
              activePosition: firstSelected.active_position,
              id: anchorEntry.id,
              entry: anchorEntry,
            },
          ]
        : []),
    ];
    const cacheTtlProjectionPrefixes = anchors.flatMap((anchor) => {
      const prefix = readCacheTtlProjectionPrefix(projection, {
        ...anchor,
        beforeRawSeq: fence?.beforeRawSeq,
      });
      return prefix ? [prefix] : [];
    });
    const lastId = typeof previousId === "string" ? previousId : null;
    const activeLeafEntryId = !fence
      ? projection.state.leafEventId
      : fence.leafId === undefined
        ? lastId
        : fence.leafId;
    if (activeLeafEntryId && previousId !== activeLeafEntryId) {
      opaqueParents.set(activeLeafEntryId, typeof previousId === "string" ? previousId : null);
    }
    const omittedPosition = selectedRows.reduce(
      (newest, row) => (sizes.has(row.event_seq) ? newest : Math.max(newest, row.active_position)),
      selection.omittedRow === undefined
        ? -1
        : selection.omittedRow.active_position - Number(sizes.has(selection.omittedRow.event_seq)),
    );
    const firstKeptRanges = readBoundedRetentionRanges(
      projection,
      rows,
      header ? 1 : 0,
      new Set(settings.filter((row) => !selectedBySeq.has(row.seq)).map((row) => row.seq)),
      omittedPosition,
      new Map([
        ...selectedRows.map((row) => [row.event_seq, row.active_position] as const),
        ...dependencyCandidates.map((row) => [row.seq, row.activePosition] as const),
        ...settings.flatMap((row) =>
          row.active_position === undefined ? [] : [[row.seq, row.active_position] as const],
        ),
        ...(boundary ? [[boundary.seq, boundary.active_position] as const] : []),
      ]),
    );
    const omittedAfterBoundary = boundary && omittedPosition > boundary.active_position;
    const version = projection.version;
    consume(
      [
        ...(header ? [{ rawSeq: header.seq, serializedBytes: headerBytes }] : []),
        ...contextSequences.map((rawSeq) => ({ rawSeq, serializedBytes: sizes.get(rawSeq)! })),
      ],
      rows.some(({ event }) => asOptionalRecord(event)?.type === "message") ? true : undefined,
    );
    return {
      version,
      activeLeafEntryId,
      opaqueParents,
      parents,
      firstKeptRanges,
      persistedSuffixStartSeq: contextSequences[0] ?? (header ? header.seq + 1 : 0),
      boundaryCount,
      events,
      cacheTtlProjectionPrefixes,
      serializedBytes,
      totalEvents: projection.state.activeEventCount,
      transcriptMutationAt: version.updatedAt,
      truncated,
      ...(omittedAfterBoundary ? { omittedAfterBoundary: true as const } : {}),
      ...(contextRows.length < fitted.rows.length
        ? {
            omittedReplacedMessages: {
              beforeRawSeq: fence?.beforeRawSeq ?? version.rawSeq! + 1,
              lastEntryId: lastId,
            },
          }
        : {}),
      ...(!truncated &&
      !fence &&
      !projection.hasUnindexedPrefix &&
      selectedRows.length + skippedRows.length === projection.state.activeEventCount
        ? { completeActivePath: true as const }
        : {}),
      ...(skippedRows.length > 0
        ? {
            skippedPromptCheckpoints: skippedRows.map((row) => ({
              rawSeq: row.event_seq,
              event: JSON.parse(row.prompt_checkpoint!),
            })),
          }
        : {}),
    };
  };
}
