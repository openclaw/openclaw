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
  sqliteNumberSet,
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
  selectActiveTranscriptIdentityRows,
} from "./session-accessor.sqlite-projection-read.js";
import type { resolveSqliteTranscriptReadScope } from "./session-accessor.sqlite-read-scope.js";
import {
  readLatestActiveBoundaryMetadata,
  resolveTranscriptBoundaryWindow,
} from "./session-accessor.sqlite-reset-window.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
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
      const boundary = readLatestActiveBoundaryMetadata(projection, "context", fence?.beforeRawSeq);
      if (boundary?.event_type !== "compaction" && boundary?.event_type !== "reset") {
        return undefined;
      }
      const { active_position: pivot, seq } = boundary;
      const [boundaryRow] = readRows(seq - 1, seq);
      if (boundaryRow?.entry.type !== "compaction" && boundaryRow?.entry.type !== "reset") {
        return undefined;
      }
      const sessionId = resolved.sessionId;
      const keepId = boundaryRow.entry.firstKeptEntryId;
      // A reset retains a tool-pairing-filtered subset (unpaired tool results drop), so its kept
      // prefix is NON-contiguous. For a reset with a kept prefix, read the explicit retained message
      // positions from the boundary window plus the verbatim tail from the reset node; the contiguous
      // build below still serves compaction and a reset that kept nothing (keepId undefined, start =
      // pivot). The boundary window is bounded and cached, so this stays a bounded read.
      const resetWindow =
        boundaryRow.entry.type === "reset" && keepId !== undefined
          ? resolveTranscriptBoundaryWindow(projection, "context", fence?.beforeRawSeq)
          : undefined;
      if (
        boundaryRow.entry.type === "reset" &&
        keepId !== undefined &&
        resetWindow?.boundarySeq !== seq
      ) {
        return undefined;
      }
      const retainedPositions = resetWindow ? new Set(resetWindow.keptMessagePositions) : undefined;
      // The first retained entry's active position: the retained reset interval is
      // [firstKeptActivePosition, start). Only context-eligible messages in that interval reach the
      // window (keptMessagePositions); any non-message or ineligible bookkeeping there — a thinking
      // change, a background-result placement, a branch summary — is reconstructed by the full reader
      // but not by this sparse window, so the prefix scan falls back when it sees one (see below).
      const firstKeptActivePosition = resetWindow?.firstKeptActivePosition;
      const positionOf = (id: string, rawSeq?: number) =>
        executeSqliteQueryTakeFirstSync(
          database.db,
          selectActiveTranscriptIdentityRows(database)
            .select("active.active_position")
            .where("identity.session_id", "=", sessionId)
            .where("identity.event_id", "=", id)
            .$if(rawSeq !== undefined, (q) => q.where("active.event_seq", "=", rawSeq!)),
        )?.active_position;
      // For a reset with a kept prefix the contiguous part is the tail from the reset node (pivot);
      // the retained prefix is added through retainedPositions in the window query below.
      const start =
        retainedPositions !== undefined ? pivot : keepId === undefined ? pivot : positionOf(keepId);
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
          "active.message_position",
          "identity.event_id",
          "identity.event_type",
        ])
        .where("active.session_id", "=", sessionId)
        .orderBy("active.active_position", "asc");
      const window = Array.from(
        iterateSqliteQuerySync(
          database.db,
          activeRows
            .where((eb) => {
              const tail = eb.and([
                eb("active.active_position", ">=", start),
                eb("active.active_position", "<=", end),
              ]);
              return retainedPositions && retainedPositions.size > 0
                ? // A retained reset interval can hold tens of thousands of message positions; pass them
                  // as a json_each set (one bind) so preparing the statement never trips SQLite's
                  // variable limit (an imported reset could otherwise throw past it, uncaught).
                  eb.or([
                    tail,
                    eb("active.message_position", "in", sqliteNumberSet([...retainedPositions])),
                  ])
                : tail;
            })
            .where("active.event_seq", "<=", fence?.beforeRawSeq ?? lastSeq),
        ),
      );
      // A reset's retained prefix is non-contiguous, so the window is the retained positions plus the
      // contiguous tail; otherwise it is the contiguous range [start, end].
      const expectedLength =
        retainedPositions !== undefined
          ? retainedPositions.size + (end - start + 1)
          : end - start + 1;
      if (!fence && window.length !== expectedLength) {
        return undefined;
      }
      // A side branch can be stored before its parent, so the reset with the greatest stored sequence
      // need not be the last boundary in conversation order. The full reader starts at the later
      // boundary; fall back rather than drop what it keeps. The fenced path checks the same below.
      if (
        !fence &&
        boundaryRow.entry.type === "reset" &&
        window.some(
          (row) =>
            row.active_position > pivot &&
            (row.event_type === "compaction" || row.event_type === "reset"),
        )
      ) {
        return undefined;
      }
      if (fence) {
        // The fence drops events written after the admitted turn, so the window is NOT the full
        // conversation length (imposing that regressed #224449's compaction path whenever a turn had
        // later tool steps). Validate shape instead: the contiguous tail from `start` must be gap-free
        // up to the fence, and for a reset the non-contiguous retained prefix (active_position < start,
        // ordered before the tail by the asc sort) must be exactly the retained positions. The
        // admitted/parent and ancestry checks below pin the window's end and chain.
        const prefixCount =
          retainedPositions !== undefined
            ? window.filter((row) => row.active_position < start).length
            : 0;
        if (
          (retainedPositions !== undefined && prefixCount !== retainedPositions.size) ||
          window.some((row, index) => {
            if (
              row.active_position > boundary.active_position &&
              (row.event_type === "compaction" || row.event_type === "reset")
            ) {
              return true;
            }
            return retainedPositions === undefined
              ? row.active_position !== start + index
              : row.active_position >= start &&
                  row.active_position !== start + (index - prefixCount);
          })
        ) {
          return undefined;
        }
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
        // A prefix-scan row inside the retained reset interval is non-message or ineligible
        // bookkeeping (a thinking change, a placement marker, a branch summary) that the sparse window
        // drops but the full reader keeps in active-path order. Reconstructing it bounded is the
        // redesign this path defers, so fall back whenever the retained interval carries one. Rows
        // before the interval (inherited thinking, already-settled placements) stay handled below.
        if (
          retainedPositions !== undefined &&
          firstKeptActivePosition !== undefined &&
          row.active_position >= firstKeptActivePosition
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
      if (window.some((row) => row.event_type === "thinking_level_change")) {
        thinking = undefined;
      }
      const carried = [...(thinking ? [thinking] : []), ...pending.values()].toSorted(
        (left, right) => left.active_position - right.active_position,
      );
      const rows = new Map([[seq, boundaryRow]]);
      const retained = [...carried, ...window];
      const missing = retained.filter((row) => row.event_seq !== seq);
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
      let hasModel = false;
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
        // A pending background result's placement marker is a non-message entry that the retained
        // prefix (selected by message_position) drops; serving the pending message without it loses
        // the result. Fall back to the full read when a retained-PREFIX entry (active_position < start)
        // carries a placement. A tail placement (>= start) is read in full and needs no fallback.
        if (placement && identity.active_position < start) {
          return undefined;
        }
        hasModel ||= identity.active_position >= start && isModelContextSource(entry);
        entry.parentId = entries.at(-1)?.id ?? null;
        entries.push(entry);
      }
      // A reset's sparse retained prefix is built from keptMessagePositions, which holds only
      // message-type entries that survive tool-result pairing (session-accessor.sqlite-reset-window).
      // So firstKeptEntryId can be a non-message or an unpaired entry that the window drops, while the
      // full reader reparents it through normalizeSessionContextEntryBoundaries. When the kept anchor is
      // absent from the retained set we cannot guarantee byte-equality, so fall back to the full read.
      if (retainedPositions !== undefined && keepId !== undefined && !ids.has(keepId)) {
        return undefined;
      }
      if (!hasModel) {
        return undefined;
      }
      if (token !== undefined && !reusePrefix && pending.size === 0 && prefixes) {
        prefixes.delete(sessionId);
        prefixes.set(sessionId, { token, start, version: projection.version, thinking });
        pruneMapToMaxSize(prefixes, MAX_VERIFIED_PREFIXES);
      }
      return {
        rows,
        entries,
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
