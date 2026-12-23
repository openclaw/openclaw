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
import {
  readSqliteDatabaseScopedWriteToken,
  sqliteSessionIdWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { hasUncommittedSqliteWrites } from "../../infra/sqlite-schema-facts.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { chunkItems } from "../../utils/chunk-items.js";
import {
  getActiveTranscriptKysely,
  readCurrentProjectionSnapshot,
  selectActiveTranscriptEventRows,
  selectActiveTranscriptIdentityRows,
} from "./session-accessor.sqlite-projection-read.js";
import type { resolveSqliteTranscriptReadScope } from "./session-accessor.sqlite-read-scope.js";
import { readLatestActiveBoundaryMetadata } from "./session-accessor.sqlite-reset-window.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import type { SessionModelContextLimits } from "./session-history-read.types.js";
import {
  MODEL_CONTEXT_PAGE_SIZE,
  type ModelContextNavigationRow,
} from "./session-model-context-pages.js";
import { isModelContextSource } from "./session-model-context-read.js";
import type { ContextEntry } from "./session-model-context-window.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import type { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import { transcriptPredicateSql } from "./transcript-payload.js";
import { parseSessionTranscriptTreeEntry } from "./transcript-tree.js";

export const MODEL_CONTEXT_PAYLOAD_BATCH_SIZE = 400;
const MAX_VERIFIED_PREFIXES = 512;

type VerifiedPrefix = {
  token: string;
  start: number;
  version: SessionTranscriptContextVersion;
  thinking?: {
    event_seq: number;
    active_position: number;
    event_id: string;
    event_type: "thinking_level_change";
  };
};

const verifiedPrefixes = createSqliteQueryCache(() => new Map<string, VerifiedPrefix>());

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

function readPrefixModelSource(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  start: number,
  lastSeq: number,
  readRows: (
    after: number,
    end: number,
    sequences?: number[],
  ) => Iterable<ModelContextNavigationRow>,
) {
  const candidates = selectActiveTranscriptEventRows(database)
    .innerJoin("transcript_event_identities as identity", (join) =>
      join
        .onRef("identity.session_id", "=", "active.session_id")
        .onRef("identity.seq", "=", "active.event_seq"),
    )
    .select([
      "active.event_seq",
      "active.active_position",
      "identity.event_id",
      "identity.event_type",
    ])
    .where("active.session_id", "=", sessionId)
    .where("active.active_position", "<", start)
    .where((eb) =>
      eb.or([
        eb("identity.event_type", "=", "model_change"),
        eb.and([
          eb("identity.event_type", "=", "message"),
          eb(transcriptPredicateSql(database.db, "message_role", "event"), "=", "assistant"),
        ]),
      ]),
    )
    .orderBy("active.active_position", "desc");
  // The newest candidate normally matches. Transcript artifacts can precede it, so widen each
  // batch, and leave a longer artifact run to the full read.
  for (
    let offset = 0, size = 1;
    offset + size <= MODEL_CONTEXT_PAYLOAD_BATCH_SIZE;
    offset += size, size *= 4
  ) {
    const batch = Array.from(
      iterateSqliteQuerySync(database.db, candidates.limit(size).offset(offset)),
    );
    if (batch.length === 0) {
      return undefined;
    }
    const sequences = batch.map((identity) => identity.event_seq);
    const rows = new Map(
      Array.from(readRows(-1, lastSeq, sequences), (row) => [row.entry.seq, row] as const),
    );
    for (const identity of batch) {
      const row = rows.get(identity.event_seq);
      if (row && isModelContextSource(row.entry)) {
        return { identity, row };
      }
    }
  }
  return undefined;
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
    kind: "model" | "messages";
    prefixToken: string | undefined;
    through?: TranscriptEntryAnchor;
    fence?: ReturnType<typeof resolveSqliteSessionTranscriptReadFence>;
    forkWindow?: SessionModelContextLimits;
  },
) {
  const { kind, through, fence, forkWindow } = options;
  try {
    const result = readCurrentProjectionSnapshot(database, resolved, (projection) => {
      if (
        projection.hasUnindexedPrefix ||
        (fence !== undefined &&
          projection.state.indexedSeq - fence.beforeRawSeq > MODEL_CONTEXT_PAGE_SIZE)
      ) {
        return undefined;
      }
      const boundary = readLatestActiveBoundaryMetadata(projection, "context", fence?.beforeRawSeq);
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
      if (forkWindow && end - start + 1 > forkWindow.maxEvents) {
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
      // A turn fence or anchor checks different ancestry. Only share complete prefix
      // checks when the session token still matches the one captured before the snapshot.
      const token =
        !forkWindow &&
        !fence &&
        !through &&
        options.prefixToken !== undefined &&
        projection.version.generation !== null &&
        !hasUncommittedSqliteWrites(database.db) &&
        options.prefixToken ===
          readSqliteDatabaseScopedWriteToken(database.db, [sqliteSessionIdWriteScope(sessionId)])
          ? options.prefixToken
          : undefined;
      const prefixes = token === undefined ? undefined : verifiedPrefixes(database.db);
      const verified = prefixes?.get(sessionId);
      const reusePrefix =
        verified !== undefined &&
        verified.token === token &&
        verified.start === start &&
        sameSessionTranscriptContextVersion(verified.version, projection.version);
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
              ...(forkWindow ? [eb("identity.event_type", "in", ["custom", "model_change"])] : []),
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
      const rows = new Map([[seq, boundaryRow]]);
      const custom: (typeof window)[number][] = [];
      let prefixBytes = 0;
      let lastModelChange: (typeof window)[number] | undefined;
      let lastReset: (typeof window)[number] | undefined;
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
          if (forkWindow && row.event_type === "reset") {
            lastReset = row;
          }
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
        if (forkWindow && row.event_type === "model_change") {
          lastModelChange = row;
          continue;
        }
        if (row.dependency_navigation_json === null) {
          return undefined;
        }
        // SAFETY: Stored dependency navigation is produced by the transcript facts owner.
        const entry = JSON.parse(row.dependency_navigation_json) as ContextEntry;
        if (forkWindow && row.event_type === "custom") {
          if (entry.type !== "custom" || entry.id !== row.event_id) {
            return undefined;
          }
          entry.seq = row.event_seq;
          const bytes = Buffer.byteLength(row.dependency_navigation_json, "utf8");
          prefixBytes += bytes;
          if (prefixBytes > forkWindow.maxBytes) {
            return undefined;
          }
          rows.set(row.event_seq, { entry, bytes, withoutCheckpointBytes: bytes });
          custom.push(row);
        }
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
      if (window.some((row) => row.event_type === "thinking_level_change")) {
        thinking = undefined;
      }
      const carried = [
        ...custom,
        ...(thinking ? [thinking] : []),
        ...(lastModelChange ? [lastModelChange] : []),
        ...(lastReset ? [lastReset] : []),
        ...pending.values(),
      ].toSorted((left, right) => left.active_position - right.active_position);
      const missing = [...carried, ...window].filter((row) => !rows.has(row.event_seq));
      for (const batch of chunkItems(missing, MODEL_CONTEXT_PAYLOAD_BATCH_SIZE)) {
        const sequences = batch.map((row) => row.event_seq);
        for (const row of readRows(-1, lastSeq, sequences)) {
          rows.set(row.entry.seq, row);
        }
      }
      const fenceParent = fence ? rows.get(window.at(-1)!.event_seq)?.entry : undefined;
      if (
        fence &&
        (!isIndexedSessionEntry(fenceParent) ||
          ("appendMode" in fenceParent && fenceParent.appendMode === "side"))
      ) {
        return undefined;
      }
      let hasModel = window.some((row) => {
        const entry = rows.get(row.event_seq)?.entry;
        return entry !== undefined && isModelContextSource(entry);
      });
      if (!hasModel && !forkWindow) {
        const model = readPrefixModelSource(database, sessionId, start, lastSeq, readRows);
        if (model) {
          rows.set(model.row.entry.seq, model.row);
          carried.push(model.identity);
          carried.sort((left, right) => left.active_position - right.active_position);
          hasModel = true;
        }
      }
      let hasAssistant = false;
      const retained = [...carried, ...window];
      const ids = new Set(retained.map((row) => row.event_id));
      const entries: ContextEntry[] = [];
      for (const identity of retained) {
        const entry = rows.get(identity.event_seq)?.entry;
        if (
          !entry ||
          entry.id !== identity.event_id ||
          entry.type !== identity.event_type ||
          (entry.id === keepId && !isIndexedSessionEntry(entry)) ||
          (forkWindow && entry.type === "label" && !ids.has(entry.targetId)) ||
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
        if (
          identity.active_position >= start &&
          placement?.resultEntryIds.some((id) => !ids.has(id))
        ) {
          return undefined;
        }
        hasAssistant ||=
          identity.active_position >= start &&
          entry.type === "message" &&
          entry.message.role === "assistant";
        entry.parentId = entries.at(-1)?.id ?? null;
        entries.push(entry);
      }
      if (
        !hasModel ||
        (forkWindow &&
          (!hasAssistant ||
            [...rows.values()].reduce((bytes, row) => bytes + row.bytes, 0) > forkWindow.maxBytes))
      ) {
        return undefined;
      }
      let boundaryCount: number | undefined;
      if (forkWindow) {
        boundaryCount = executeSqliteQueryTakeFirstSync(
          database.db,
          selectActiveTranscriptIdentityRows(database)
            .select((eb) => eb.fn.count<number>("identity.seq").as("count"))
            .where("identity.session_id", "=", sessionId)
            .where("identity.event_type", "in", ["compaction", "reset"])
            .where("active.active_position", "<=", end)
            .$if(fence !== undefined, (query) =>
              query.where("active.event_seq", "<", fence!.beforeRawSeq),
            ),
        )?.count;
        if (boundaryCount === undefined) {
          return undefined;
        }
      }
      if (token !== undefined && !reusePrefix && pending.size === 0 && prefixes) {
        prefixes.delete(sessionId);
        prefixes.set(sessionId, { token, start, version: projection.version, thinking });
        pruneMapToMaxSize(prefixes, MAX_VERIFIED_PREFIXES);
      }
      const newest =
        fence || through || forkWindow
          ? undefined
          : executeSqliteQueryTakeFirstSync(
              database.db,
              db
                .selectFrom("transcript_event_identities")
                .select(["seq", "event_id", "event_type"])
                .where("session_id", "=", sessionId)
                .where("seq", "<=", projection.state.indexedSeq)
                .orderBy("seq", "desc")
                .limit(1),
            );
      return {
        rows,
        entries,
        appendParentId:
          newest?.seq === projection.state.indexedSeq && newest.event_type !== "leaf"
            ? newest.event_id
            : undefined,
        boundaryCount,
        observedSeqs:
          kind === "messages" || forkWindow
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
