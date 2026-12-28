import { parseDateFirstTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { sql } from "kysely";
import {
  BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
  type BackgroundResultPlacement,
  isPendingBackgroundResultMessage,
  readBackgroundResultPlacement,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { jsonPathValue } from "../../infra/database-engine/json-values.js";
import {
  createSqliteQueryCache,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import {
  getOrLoadSqliteDatabaseAdmissionForPath,
  getSqliteDatabaseAdmissionIdentityForPath,
  readSqliteDatabaseScopedWriteToken,
  sqliteSessionIdWriteScope,
  type SqliteDatabaseAdmissionKey,
} from "../../infra/sqlite-database-admission.js";
import { hasUncommittedSqliteWrites } from "../../infra/sqlite-schema-facts.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { chunkItems } from "../../utils/chunk-items.js";
import {
  getActiveTranscriptKysely,
  readCurrentProjectionSnapshot,
  selectActiveTranscriptIdentityRows,
} from "./session-accessor.sqlite-projection-read.js";
import type { resolveSqliteTranscriptReadScope } from "./session-accessor.sqlite-read-scope.js";
import {
  readLatestActiveBoundaryMetadata,
  resolveTranscriptBoundaryWindow,
} from "./session-accessor.sqlite-reset-window.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import { readCacheTtlProjectionPrefix } from "./session-cache-ttl-prefix.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import type { SessionHistoryReadLimits } from "./session-history-read.types.js";
import {
  MODEL_CONTEXT_PAGE_SIZE,
  type ModelContextNavigationRow,
} from "./session-model-context-pages.js";
import {
  collectSessionModelContextRequests,
  collectSessionPendingBackgroundResultRequests,
  isModelContextSource,
} from "./session-model-context-read.js";
import {
  selectBoundedModelRequests,
  type ContextEntry,
  type ModelContextRequest,
} from "./session-model-context-window.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import type { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import { parseSessionTranscriptTreeEntry } from "./transcript-tree.js";

export const MODEL_CONTEXT_PAYLOAD_BATCH_SIZE = 400;
const MAX_VERIFIED_PREFIXES = 512;
const RESET_REPLY_LOOKUP_BATCHES = [1, 4, 16, 64, 256];

type VerifiedPrefix = {
  generation: string;
  start: number;
  startSeq: number;
  pivotSeq: number;
  thinking?: {
    event_seq: number;
    active_position: number;
    event_id: string;
    event_type: "thinking_level_change";
  };
};

const verifiedPrefixes = createSqliteQueryCache(() => new Map<string, VerifiedPrefix>());
const verifiedPrefixAdmission: SqliteDatabaseAdmissionKey<Map<string, VerifiedPrefix>> = {
  name: "model-context-verified-prefixes",
  schemaDependent: true,
  read: (value) => (value instanceof Map ? value : undefined),
};

function readCompactedModelContextPageSequences(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  prefixLength: number,
  lastSeq: number,
  window: readonly { event_seq: number }[],
): number[] {
  const db = getActiveTranscriptKysely(database);
  const events = db
    .selectFrom("session_transcript_active_events")
    .where("session_id", "=", sessionId);
  const maxPages = Math.floor(lastSeq / MODEL_CONTEXT_PAGE_SIZE) + 1;
  if (prefixLength <= maxPages) {
    const prefixPages = events
      .select((eb) => eb.fn.min<number>("event_seq").as("seq"))
      .where("active_position", "<", prefixLength)
      .groupBy((eb) => eb("event_seq", "/", sql.lit(MODEL_CONTEXT_PAGE_SIZE)));
    return [
      ...Array.from(iterateSqliteQuerySync(database.db, prefixPages), (row) => row.seq),
      ...window.map((row) => row.event_seq),
    ];
  }

  const first = events
    .where("event_seq", "<=", lastSeq)
    .select((eb) => eb.fn.min<number | null>("event_seq").as("seq"));
  const pages = db
    .withRecursive("occupied_pages", (query) =>
      first.unionAll(
        query
          .selectFrom("occupied_pages")
          .where("seq", "is not", null)
          .select((eb) =>
            first
              .where(
                "event_seq",
                ">",
                /* kysely-allow-raw: set the low bits of a sequence to the end of its power-of-two page. */
                sql<number>`(${eb.ref("occupied_pages.seq")} | ${sql.lit(MODEL_CONTEXT_PAGE_SIZE - 1)})`,
              )
              .as("seq"),
          ),
      ),
    )
    .selectFrom("occupied_pages")
    .where("seq", "is not", null)
    .select((eb) => eb.ref("seq").$notNull().as("seq"));
  return Array.from(iterateSqliteQuerySync(database.db, pages), (row) => row.seq);
}

export function readSecondNewestMarkerSeq(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  marker: NonNullable<SessionHistoryReadLimits["startAtSecondNewest"]>,
  lastSeq: number,
): number | undefined {
  const rows = iterateSqliteQuerySync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("transcript_event_identities")
      .select("seq")
      .where("session_id", "=", sessionId)
      .where("event_id", ">=", marker.idPrefix)
      .where("event_id", "<", `${marker.idPrefix}\uffff`)
      .where("created_at", "<=", marker.recordedBy)
      .where("seq", "<=", lastSeq),
  );
  const startSeq = Array.from(rows, (row) => row.seq).toSorted((left, right) => right - left)[1];
  if (startSeq === undefined) {
    return undefined;
  }
  const boundary = executeSqliteQueryTakeFirstSync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("transcript_event_identities")
      .select("seq")
      .where("session_id", "=", sessionId)
      .where("event_type", "in", ["compaction", "reset"])
      .where("seq", ">", startSeq)
      .where("seq", "<=", lastSeq)
      .limit(1),
  );
  return boundary ? undefined : startSeq;
}

export function readHistoryTailStart(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">,
  resolved: ReturnType<typeof resolveSqliteTranscriptReadScope>,
  lastSeq: number,
  limits: SessionHistoryReadLimits,
  readRows: (
    after: number,
    end: number,
    sequences?: number[],
  ) => Iterable<ModelContextNavigationRow>,
  navigation: Map<number, ModelContextNavigationRow>,
  readSizes: (requests: readonly ModelContextRequest[]) => Map<ContextEntry, number>,
) {
  const result = readCurrentProjectionSnapshot(database, resolved, (projection) => {
    const boundary = readLatestActiveBoundaryMetadata(projection, "context", lastSeq + 1);
    if (boundary?.event_type === "compaction") {
      const [row] = readRows(boundary.seq - 1, boundary.seq);
      return parseDateFirstTimestampMs(row?.entry.timestamp);
    }
    const reset = boundary && resolveTranscriptBoundaryWindow(projection, "context", lastSeq + 1);
    const db = getActiveTranscriptKysely(database);
    const active = db
      .selectFrom("session_transcript_active_events as active")
      .where("active.session_id", "=", resolved.sessionId)
      .where("active.event_seq", "<=", lastSeq)
      .select(["active.active_position", "active.event_seq"]);
    function* loadRows(events: Iterable<{ event_seq: number }>) {
      const load = (sequences: number[]) => {
        const missing = sequences.filter((seq) => !navigation.has(seq));
        const rows = new Map<number, ModelContextNavigationRow>();
        if (missing.length) {
          for (const row of readRows(-1, lastSeq, missing)) {
            rows.set(row.entry.seq, row);
          }
        }
        return sequences.map((seq) => (navigation.get(seq) ?? rows.get(seq))!);
      };
      const batch: number[] = [];
      for (const { event_seq: seq } of events) {
        batch.push(seq);
        if (batch.length === MODEL_CONTEXT_PAYLOAD_BATCH_SIZE) {
          yield* load(batch);
          batch.length = 0;
        }
      }
      yield* load(batch);
    }
    const deferred = new Map<string, ContextEntry>();
    const excluded = active
      .where("active.context_eligible", "=", 0)
      .leftJoin("session_transcript_active_event_facts as facts", (join) =>
        join
          .onRef("facts.session_id", "=", "active.session_id")
          .onRef("facts.seq", "=", "active.event_seq"),
      )
      .where((eb) =>
        eb.or([eb("facts.seq", "is", null), eb("facts.dependency_navigation_json", "!=", "{}")]),
      );
    for (const row of loadRows(iterateSqliteQuerySync(database.db, excluded))) {
      const { entry } = row;
      if (entry.type === "message" && isPendingBackgroundResultMessage(entry.message)) {
        navigation.set(entry.seq, row);
        deferred.set(entry.id, entry);
      }
    }
    const dependencies = [...deferred.values()];
    if (dependencies.length) {
      const controls = selectActiveTranscriptIdentityRows(database)
        .select("active.event_seq")
        .where("identity.session_id", "=", resolved.sessionId)
        .where("identity.seq", "<=", lastSeq)
        .where("identity.event_type", "in", ["custom", "reset", "branch_summary"]);
      for (const row of loadRows(iterateSqliteQuerySync(database.db, controls))) {
        if (row.entry.type !== "custom" || readBackgroundResultPlacement(row.entry)) {
          dependencies.push(row.entry);
        }
      }
    }
    const pending = collectSessionPendingBackgroundResultRequests(
      dependencies.toSorted((a, b) => a.seq - b.seq),
    );
    const requestsFor = (events: Iterable<{ event_seq: number }>) => {
      const rows = Array.from(loadRows(events));
      const entries = rows.map((row) => row.entry);
      const sources: ContextEntry[] = [];
      for (const entry of entries) {
        for (const id of readBackgroundResultPlacement(entry)?.resultEntryIds ?? []) {
          const source = deferred.get(id);
          if (source && !entries.includes(source)) {
            sources.push(source);
          }
        }
      }
      const bySeq = new Map(rows.map((row) => [row.entry.seq, row]));
      return collectSessionModelContextRequests([...sources, ...entries]).map((request) => ({
        request,
        row: (navigation.get(request.entry.seq) ?? bySeq.get(request.entry.seq))!,
      }));
    };
    const candidates = active
      .where("active.active_position", ">", reset?.boundaryActivePosition ?? -1)
      .orderBy("active.active_position", "desc");
    const readPage = (before: number) => {
      const recent = Array.from(
        iterateSqliteQuerySync(
          database.db,
          candidates.where("active.active_position", "<", before).limit(MODEL_CONTEXT_PAGE_SIZE),
        ),
      );
      return {
        nextBefore: recent.at(-1)?.active_position ?? 0,
        batch: requestsFor(recent.toReversed()),
      };
    };
    const kept = reset
      ? iterateSqliteQuerySync(
          database.db,
          active
            .where(
              "active.active_position",
              ">=",
              reset.firstKeptActivePosition ?? reset.boundaryActivePosition,
            )
            .where("active.active_position", "<=", reset.boundaryActivePosition)
            .orderBy("active.active_position", "asc"),
        )
      : [];
    const requests: ModelContextRequest[] = [];
    const appendNewestFirst = (batch: ReturnType<typeof requestsFor>) => {
      for (const { request, row } of batch.toReversed()) {
        navigation.set(request.entry.seq, row);
        requests.push(request);
      }
    };
    let before = projection.state.activeEventCount;
    while (before > 0 && requests.length <= limits.maxEvents) {
      const page = readPage(before);
      appendNewestFirst(page.batch);
      before = page.nextBefore;
    }
    appendNewestFirst(requestsFor(kept));
    const prefix = {
      get bytes() {
        let bytes = 0;
        while (before > 0) {
          const page = readPage(before);
          for (const { request, row } of page.batch) {
            bytes += request.omitCheckpoint ? row.withoutCheckpointBytes : row.bytes;
          }
          before = page.nextBefore;
        }
        return bytes;
      },
    };
    const selected = selectBoundedModelRequests(
      requests.toReversed(),
      readSizes,
      limits,
      prefix,
      pending,
    );
    const entry = selected.find((request) => request.entry.type !== "reset")?.entry;
    return parseDateFirstTimestampMs(
      entry?.type === "message" ? entry.message.timestamp : entry?.timestamp,
    );
  });
  return { contextStartTimestamp: result.kind === "value" ? result.value : undefined };
}

export function readCompactedModelContextNavigation(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">,
  resolved: ReturnType<typeof resolveSqliteTranscriptReadScope>,
  readRows: (
    after: number,
    end: number,
    sequences?: number[],
  ) => Iterable<ModelContextNavigationRow>,
  options: {
    kind: "model" | "fork" | "messages";
    prefixToken: string | undefined;
    through?: TranscriptEntryAnchor;
    fence?: ReturnType<typeof resolveSqliteSessionTranscriptReadFence>;
  },
) {
  const { kind, through, fence } = options;
  try {
    const result = readCurrentProjectionSnapshot(database, resolved, (projection) => {
      if (
        projection.hasUnindexedPrefix ||
        (fence !== undefined &&
          projection.state.indexedSeq - fence.beforeRawSeq > MODEL_CONTEXT_PAGE_SIZE)
      ) {
        return undefined;
      }
      const beforeSeq = fence?.beforeRawSeq ?? (through && through.rawSeq + 1);
      const boundary = readLatestActiveBoundaryMetadata(projection, "context", beforeSeq);
      if (!boundary) {
        return undefined;
      }
      const { active_position: pivot, seq } = boundary;
      const [boundaryRow] = readRows(seq - 1, seq);
      if (
        boundaryRow?.entry.type !== boundary.event_type ||
        (boundaryRow.entry.type !== "compaction" && boundaryRow.entry.type !== "reset")
      ) {
        return undefined;
      }
      const sessionId = resolved.sessionId;
      const keepId = boundaryRow.entry.firstKeptEntryId;
      const positionOf = (id: string, rawSeq?: number) =>
        executeSqliteQueryTakeFirstSync(
          database.db,
          selectActiveTranscriptIdentityRows(database)
            .select("active.active_position")
            .where("identity.session_id", "=", sessionId)
            .where("identity.event_id", "=", id)
            .$if(rawSeq !== undefined, (q) => q.where("active.event_seq", "=", rawSeq!)),
        )?.active_position;
      const start = keepId === undefined ? pivot : positionOf(keepId);
      const { activeEventCount, indexedSeq } = projection.state;
      const end = through ? positionOf(through.entryId, through.rawSeq) : activeEventCount - 1;
      if (start === undefined || end === undefined || start > pivot || end < pivot) {
        return undefined;
      }
      const lastSeq = through?.rawSeq ?? indexedSeq;
      const db = getActiveTranscriptKysely(database);
      const activeRows = db
        .selectFrom("session_transcript_active_events as active")
        .leftJoin("transcript_event_identities as identity", (join) =>
          join
            .onRef("identity.session_id", "=", "active.session_id")
            .onRef("identity.seq", "=", "active.event_seq")
            .on("identity.seq", "<=", lastSeq)
            .on((eb) =>
              !through
                ? eb("identity.parent_id", "is not", eb.ref("identity.event_id"))
                : eb.or([
                    eb.and([
                      eb("active.active_position", "=", 0),
                      eb("identity.parent_id", "is", null),
                    ]),
                    eb.exists(
                      eb
                        .selectFrom("session_transcript_active_events as previous")
                        .innerJoin("transcript_event_identities as parent", (parentJoin) =>
                          parentJoin
                            .onRef("parent.session_id", "=", "previous.session_id")
                            .onRef("parent.seq", "=", "previous.event_seq"),
                        )
                        .select("parent.seq")
                        .whereRef("previous.session_id", "=", "active.session_id")
                        .where(
                          "previous.active_position",
                          "=",
                          eb("active.active_position", "-", 1),
                        )
                        .whereRef("parent.event_id", "=", "identity.parent_id")
                        .whereRef("parent.seq", "<", "identity.seq"),
                    ),
                  ]),
            ),
        )
        .select([
          "active.event_seq",
          "active.active_position",
          "identity.event_id",
          "identity.event_type",
        ])
        .where("active.session_id", "=", sessionId)
        .orderBy("active.active_position", "asc");
      const recent = new Map<number, ModelContextNavigationRow>();
      const hasRecentModel = (candidates: typeof activeRows) => {
        let offset = 0;
        for (const size of RESET_REPLY_LOOKUP_BATCHES) {
          const batch = candidates
            .where("identity.event_type", "is not", null)
            .clearOrderBy()
            .orderBy("active.active_position", "desc")
            .limit(size)
            .offset(offset);
          const sequences = Array.from(
            iterateSqliteQuerySync(database.db, batch),
            (row) => row.event_seq,
          );
          let found = false;
          for (const row of readRows(-1, lastSeq, sequences)) {
            const { entry } = row;
            recent.set(entry.seq, row);
            found ||= isModelContextSource(entry) && (kind !== "fork" || entry.type === "message");
          }
          if (found || sequences.length < size) {
            return found;
          }
          offset += size;
        }
        return false;
      };
      // Before any other work, leave a reset without a nearby model reply to the full read.
      if (
        boundary.event_type === "reset" &&
        !hasRecentModel(
          activeRows
            .where("active.active_position", ">=", start)
            .where("active.active_position", "<=", end)
            .where("active.event_seq", "<", fence?.beforeRawSeq ?? lastSeq + 1),
        ) &&
        !hasRecentModel(activeRows.where("active.active_position", "<", start))
      ) {
        return undefined;
      }
      const window = Array.from(
        iterateSqliteQuerySync(
          database.db,
          activeRows
            .where("active.active_position", ">=", start)
            .where("active.active_position", "<=", end)
            .where("active.event_seq", "<=", fence?.beforeRawSeq ?? lastSeq),
        ),
      );
      if (!fence && window.length !== end - start + 1) {
        return undefined;
      }
      if (
        window.some(
          (row, index) =>
            row.active_position !== start + index ||
            (row.active_position > pivot &&
              (row.event_type === "compaction" || row.event_type === "reset")),
        )
      ) {
        return undefined;
      }
      if (fence) {
        const admitted = window.pop();
        const parent = window.at(-1);
        if (
          admitted?.event_seq !== fence.beforeRawSeq ||
          admitted.event_id !== fence.admission.entryId ||
          parent?.event_seq !== fence.beforeRawSeq - 1 ||
          parent.event_id !== fence.admission.effectiveParentId
        ) {
          return undefined;
        }
        const brokenAncestry = executeSqliteQueryTakeFirstSync(
          database.db,
          db
            .selectFrom("session_transcript_active_events as active")
            .innerJoin("transcript_event_identities as identity", (join) =>
              join
                .onRef("identity.session_id", "=", "active.session_id")
                .onRef("identity.seq", "=", "active.event_seq"),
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
            .select("active.event_seq")
            .where("active.session_id", "=", sessionId)
            .where("active.active_position", "<=", admitted.active_position)
            .whereRef("identity.parent_id", "is not", "parent.event_id")
            .limit(1),
        );
        if (brokenAncestry) {
          return undefined;
        }
        const laterUnclassified = executeSqliteQueryTakeFirstSync(
          database.db,
          getSessionKysely(database.db)
            .selectFrom("transcript_events")
            .select("seq")
            .where("session_id", "=", sessionId)
            .where("seq", ">=", fence.beforeRawSeq)
            .where((eb) =>
              eb.or([eb("navigation_last_type", "is", null), eb("navigation_valid", "=", 0)]),
            )
            .limit(1),
        );
        if (laterUnclassified) {
          return undefined;
        }
      }
      // A turn fence or anchor checks different ancestry. Share complete prefix checks
      // across post-compaction appends and idle connection reopens while generation,
      // compaction boundary, and the active event at `start` stay unchanged. Metadata
      // edits that preserve generation (`transcriptRewritePreservesAdmission`) only
      // touch `__openclaw` metadata on message rows and cannot alter entry type, ID,
      // thinking level, or background-result placement.
      const generation = projection.version.generation;
      const startSeq = window[0]?.event_seq;
      const cacheable =
        !fence &&
        !through &&
        options.prefixToken !== undefined &&
        generation !== null &&
        startSeq !== undefined &&
        !hasUncommittedSqliteWrites(database.db) &&
        options.prefixToken ===
          readSqliteDatabaseScopedWriteToken(database.db, [sqliteSessionIdWriteScope(sessionId)]);
      const prefixes = !cacheable
        ? undefined
        : !isPostgresSqlConnection(database.db) &&
            database.path &&
            database.path !== ":memory:" &&
            getSqliteDatabaseAdmissionIdentityForPath(database.path) !== undefined
          ? getOrLoadSqliteDatabaseAdmissionForPath(
              database.path,
              verifiedPrefixAdmission,
              () => new Map<string, VerifiedPrefix>(),
            )
          : verifiedPrefixes(database.db);
      const verified = prefixes?.get(sessionId);
      const reusePrefix =
        verified !== undefined &&
        verified.generation === generation &&
        verified.start === start &&
        verified.startSeq === startSeq &&
        verified.pivotSeq === seq;
      if (reusePrefix && prefixes && verified) {
        prefixes.delete(sessionId);
        prefixes.set(sessionId, verified);
      }
      const dependency = /* kysely-allow-raw: fixed stored dependency navigation column. */ sql.ref(
        "facts.dependency_navigation_json",
      );
      const prefix = iterateSqliteQuerySync(
        database.db,
        activeRows
          .leftJoin("session_transcript_active_event_facts as facts", (join) =>
            join
              .onRef("facts.session_id", "=", "active.session_id")
              .onRef("facts.seq", "=", "active.event_seq"),
          )
          .select("facts.dependency_navigation_json")
          .where("active.active_position", "<", start)
          .where((eb) =>
            eb.or([
              eb("identity.event_type", "is not", "message"),
              eb("active.context_eligible", "is not", 1),
              ...(fence ? [eb("active.event_seq", ">=", fence.beforeRawSeq)] : []),
            ]),
          )
          .where((eb) =>
            eb.or([
              eb("identity.event_type", "is", null),
              ...(fence ? [eb("active.event_seq", ">=", fence.beforeRawSeq)] : []),
              eb("identity.event_type", "in", ["thinking_level_change", "reset", "branch_summary"]),
              eb("facts.seq", "is", null),
              eb.and([
                eb("identity.event_type", "=", "message"),
                eb(
                  jsonPathValue(
                    database.db,
                    dependency,
                    sql.lit("$.message.openclawModelPlacement"),
                  ),
                  "=",
                  "pending",
                ),
              ]),
              eb.and([
                eb("identity.event_type", "=", "custom"),
                eb(
                  jsonPathValue(database.db, dependency, sql.lit("$.customType")),
                  "=",
                  BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
                ),
              ]),
            ]),
          ),
      );
      const pending = new Map<string, (typeof window)[number]>();
      let thinking = reusePrefix ? verified.thinking : undefined;
      for (const row of reusePrefix ? [] : prefix) {
        if (
          row.event_id === null ||
          row.event_type === null ||
          (fence !== undefined && row.event_seq >= fence.beforeRawSeq)
        ) {
          return undefined;
        }
        if (row.event_type === "reset" || row.event_type === "branch_summary") {
          pending.clear();
          continue;
        }
        if (row.event_type === "thinking_level_change") {
          thinking = {
            event_seq: row.event_seq,
            active_position: row.active_position,
            event_id: row.event_id,
            event_type: row.event_type,
          };
          continue;
        }
        if (row.dependency_navigation_json === null) {
          return undefined;
        }
        // SAFETY: Stored dependency navigation is produced by the transcript facts owner.
        const entry = JSON.parse(row.dependency_navigation_json) as ContextEntry;
        if (entry.type === "message" && isPendingBackgroundResultMessage(entry.message)) {
          pending.set(row.event_id, row);
          continue;
        }
        let placement: BackgroundResultPlacement | undefined;
        try {
          placement = readBackgroundResultPlacement(entry);
        } catch {
          return undefined;
        }
        for (const id of placement?.resultEntryIds ?? []) {
          pending.delete(id);
        }
      }
      if (kind === "fork") {
        // Kept tool results can depend on projections saved before the compaction.
        const anchor = { activePosition: start, id: "", entry: {} };
        const cached = readCacheTtlProjectionPrefix(projection, anchor)?.entries ?? [];
        const ids = cached.flatMap(({ id }) => (typeof id === "string" ? [id] : []));
        const saved = activeRows.where("identity.event_id", "in", ids);
        for (const row of iterateSqliteQuerySync(database.db, saved)) {
          pending.set(row.event_id!, row);
        }
      }
      const prefixThinking = thinking;
      if (window.some((row) => row.event_type === "thinking_level_change")) {
        thinking = undefined;
      }
      const rows = new Map([[seq, boundaryRow]]);
      const loadRows = (identities: typeof window) => {
        const missing = identities.filter(({ event_seq }) => {
          const row = recent.get(event_seq);
          if (row) {
            rows.set(event_seq, row);
          }
          return !row;
        });
        for (const batch of chunkItems(missing, MODEL_CONTEXT_PAYLOAD_BATCH_SIZE)) {
          const sequences = batch.map((row) => row.event_seq);
          for (const row of readRows(-1, lastSeq, sequences)) {
            rows.set(row.entry.seq, row);
          }
        }
      };
      loadRows(window.filter((row) => row.event_seq !== seq));
      // No reply since the boundary: carry the earlier model, and for forks all rows after it.
      const tail = thinking ? new Map(pending).set(thinking.event_id, thinking) : new Map(pending);
      const isMessage = (entry: ContextEntry) => entry.type === "message";
      const loaded = [...rows.values()].map(({ entry }) => entry);
      // After a reset, forks skip delivery rows to find the last reply and its tool results.
      const forkTail =
        kind === "fork" &&
        !loaded.some(
          (entry) =>
            entry.type === "message" &&
            (boundary.event_type !== "reset" ||
              entry.message.role !== "assistant" ||
              isModelContextSource(entry)),
        );
      if (forkTail || !loaded.some(isModelContextSource)) {
        const candidates = activeRows
          .where("active.active_position", "<", start)
          .where("identity.event_type", "is not", null)
          .clearOrderBy()
          .orderBy("active.active_position", "desc");
        for (const row of iterateSqliteQuerySync(database.db, candidates)) {
          const [candidate] = recent.has(row.event_seq)
            ? [recent.get(row.event_seq)]
            : readRows(row.event_seq - 1, row.event_seq);
          const isSource = candidate !== undefined && isModelContextSource(candidate.entry);
          if (forkTail || isSource) {
            tail.set(row.event_id!, row);
          }
          if (isSource && (!forkTail || isMessage(candidate.entry))) {
            break;
          }
        }
      }
      const carried = [...tail.values()].toSorted((a, b) => a.active_position - b.active_position);
      loadRows(carried);
      const retained = [...carried, ...window];
      const fenceParent = fence ? rows.get(window.at(-1)!.event_seq)?.entry : undefined;
      if (
        fence &&
        (!isIndexedSessionEntry(fenceParent) ||
          ("appendMode" in fenceParent && fenceParent.appendMode === "side"))
      ) {
        return undefined;
      }
      const ids = new Set(retained.map((row) => row.event_id));
      const entries: ContextEntry[] = [];
      for (const identity of retained) {
        const entry = rows.get(identity.event_seq)?.entry;
        if (
          !entry ||
          entry.id !== identity.event_id ||
          entry.type !== identity.event_type ||
          (entry.id === keepId && !isIndexedSessionEntry(entry)) ||
          entry.parentId === entry.id ||
          (Object.hasOwn(entry, "parentId") && !parseSessionTranscriptTreeEntry(entry))
        ) {
          return undefined;
        }
        let placement: BackgroundResultPlacement | undefined;
        try {
          placement = readBackgroundResultPlacement(entry);
        } catch {
          return undefined;
        }
        if (placement?.resultEntryIds.some((id) => !ids.has(id))) {
          return undefined;
        }
        entry.parentId = entries.at(-1)?.id ?? null;
        entries.push(entry);
      }
      if (!entries.some(isModelContextSource) || (kind === "fork" && !entries.some(isMessage))) {
        return undefined;
      }
      if (
        prefixes &&
        !reusePrefix &&
        pending.size === 0 &&
        generation !== null &&
        startSeq !== undefined
      ) {
        prefixes.delete(sessionId);
        prefixes.set(sessionId, {
          generation,
          start,
          startSeq,
          pivotSeq: seq,
          thinking: prefixThinking,
        });
        pruneMapToMaxSize(prefixes, MAX_VERIFIED_PREFIXES);
      }
      return {
        rows,
        entries,
        appendParentId: fence || through ? undefined : projection.state.leafEventId,
        observedSeqs:
          kind === "messages"
            ? []
            : readCompactedModelContextPageSequences(database, sessionId, start, lastSeq, window),
      };
    });
    return result.kind === "value" ? result.value : undefined;
  } catch (error) {
    if (error instanceof SessionTranscriptColdError) {
      return undefined;
    }
    throw error;
  }
}
