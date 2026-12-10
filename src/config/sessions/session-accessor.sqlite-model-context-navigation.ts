import { sql } from "kysely";
import {
  BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
  type BackgroundResultPlacement,
  isPendingBackgroundResultMessage,
  readBackgroundResultPlacement,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { isTranscriptArtifactProvider } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import { jsonPathValue } from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { chunkItems } from "../../utils/chunk-items.js";
import {
  getActiveTranscriptKysely,
  readCurrentProjectionSnapshot,
  selectActiveTranscriptIdentityRows,
} from "./session-accessor.sqlite-projection-read.js";
import type { resolveSqliteTranscriptReadScope } from "./session-accessor.sqlite-read-scope.js";
import { readLatestActiveBoundaryMetadata } from "./session-accessor.sqlite-reset-window.js";
import {
  MODEL_CONTEXT_PAGE_SIZE,
  type ModelContextNavigationRow,
} from "./session-model-context-pages.js";
import type { ContextEntry } from "./session-model-context-window.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import type { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";

export const MODEL_CONTEXT_PAYLOAD_BATCH_SIZE = 400;

function readCompactedModelContextPageSequences(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  prefixLength: number,
  indexedSeq: number,
  window: readonly { event_seq: number }[],
): number[] {
  const db = getActiveTranscriptKysely(database);
  const events = db
    .selectFrom("session_transcript_active_events")
    .where("session_id", "=", sessionId);
  const maxPages = Math.floor(indexedSeq / MODEL_CONTEXT_PAGE_SIZE) + 1;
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

  const first = events.select((eb) => eb.fn.min<number | null>("event_seq").as("seq"));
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

/** Borrow the active-path owner before projecting payloads in a compacted or reset model window. */
export function readCompactedModelContextNavigation(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">,
  resolved: ReturnType<typeof resolveSqliteTranscriptReadScope>,
  readRows: (
    after: number,
    end: number,
    sequences?: number[],
  ) => Iterable<ModelContextNavigationRow>,
  fence?: ReturnType<typeof resolveSqliteSessionTranscriptReadFence>,
) {
  try {
    const result = readCurrentProjectionSnapshot(database, resolved, (projection) => {
      // Opaque imported ancestry needs the full tree's retained-anchor normalization.
      if (projection.hasUnindexedPrefix) {
        return undefined;
      }
      const boundary = readLatestActiveBoundaryMetadata(projection, "context", fence?.beforeRawSeq);
      // Absent boundaries still need exact prefix byte costs; compaction keeps its unfenced scope.
      if (
        boundary?.event_type !== "reset" &&
        (boundary?.event_type !== "compaction" || fence !== undefined)
      ) {
        return undefined;
      }
      const boundaryRow = Array.from(readRows(boundary.seq - 1, boundary.seq))[0];
      if (boundaryRow?.entry.type !== boundary.event_type) {
        return undefined;
      }
      // A reset keeps only its paired lines before the boundary and retires pending results,
      // so its read starts at the kept window; older history supplies only inherited state.
      const reset = boundary.event_type === "reset";
      const sessionId = resolved.sessionId;
      const keepId = boundaryRow.entry.firstKeptEntryId;
      const start =
        keepId === undefined
          ? boundary.active_position
          : executeSqliteQueryTakeFirstSync(
              database.db,
              selectActiveTranscriptIdentityRows(database)
                .select("active.active_position")
                .where("identity.session_id", "=", sessionId)
                .where("identity.event_id", "=", keepId),
            )?.active_position;
      // Unknown/off-branch keep markers retain the canonical reader's behavior.
      if (start === undefined || start > boundary.active_position) {
        return undefined;
      }
      const db = getActiveTranscriptKysely(database);
      const activeRows = db
        .selectFrom("session_transcript_active_events as active")
        .leftJoin("transcript_event_identities as identity", (join) =>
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
        .orderBy("active.active_position", "asc");
      const window = Array.from(
        iterateSqliteQuerySync(
          database.db,
          activeRows
            .where("active.active_position", ">=", start)
            .$if(fence !== undefined, (query) =>
              query.where("active.event_seq", "<=", fence!.beforeRawSeq),
            ),
        ),
      );
      if (fence) {
        // The current path certifies the fenced prefix only while the admitted entry directly
        // extends the row written just before it (the leaf the canonical fenced read selects)
        // and no row written after admission sits inside the window's ancestry; a sibling
        // append, rewrite, branch or forward-linked side entry keeps the canonical reader.
        if (window.some((row, index) => row.active_position !== start + index)) {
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
      }
      const dependency = /* kysely-allow-raw: fixed stored dependency navigation column. */ sql.ref(
        "facts.dependency_navigation_json",
      );
      // The discarded prefix reaches the window only through unplaced background results,
      // placements of those results, and the latest thinking level. Select just those rows,
      // plus any row whose dependency facts cannot be certified.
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
              eb("identity.event_type", "is", null),
              eb("identity.event_type", "in", ["thinking_level_change", "reset", "branch_summary"]),
              // Context-eligible messages never carry dependency navigation.
              eb.and([
                eb("facts.seq", "is", null),
                eb.or([
                  eb("identity.event_type", "!=", "message"),
                  eb("active.context_eligible", "is not", 1),
                ]),
              ]),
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
      // Mirror canonical pending-result retention over the discarded prefix.
      const pending = new Map<string, (typeof window)[number]>();
      let thinking: (typeof window)[number] | undefined;
      // A reset retired every pending result, so its prefix supplies only the thinking level below.
      for (const row of reset ? [] : prefix) {
        if (row.event_id === null || row.event_type === null) {
          return undefined;
        }
        if (row.event_type === "reset" || row.event_type === "branch_summary") {
          pending.clear();
          continue;
        }
        if (row.event_type === "thinking_level_change") {
          thinking = row;
          continue;
        }
        // Missing identities or dependency facts cannot certify what the prefix omits.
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
          // The canonical reader owns invalid-placement errors.
          return undefined;
        }
        for (const id of placement?.resultEntryIds ?? []) {
          pending.delete(id);
        }
      }
      if (window.some((row) => row.event_type === "thinking_level_change")) {
        thinking = undefined;
      } else if (reset) {
        // The indexed lookup below answers "no older thinking change" only when every older
        // current-path row has its identity; a missing one (including a duplicate imported id,
        // whose identity points at the first row) keeps the canonical reader. A fenced read also
        // cannot reach past a row written after the admitted message; one in the omitted prefix
        // (a forward-linked import) can hide the inherited thinking change from the canonical
        // fenced tree. One pass over the older rows answers both.
        const gap = executeSqliteQueryTakeFirstSync(
          database.db,
          activeRows
            .where("active.active_position", "<", start)
            .where((eb) =>
              fence
                ? eb.or([
                    eb("identity.seq", "is", null),
                    eb("active.event_seq", ">=", fence.beforeRawSeq),
                  ])
                : eb("identity.seq", "is", null),
            )
            .limit(1),
        );
        if (gap) {
          return undefined;
        }
        thinking = executeSqliteQueryTakeFirstSync(
          database.db,
          selectActiveTranscriptIdentityRows(database)
            .select([
              "active.event_seq",
              "active.active_position",
              "identity.event_id",
              "identity.event_type",
            ])
            .where("identity.session_id", "=", sessionId)
            .where("identity.event_type", "=", "thinking_level_change")
            .where("active.active_position", "<", start)
            // Match the canonical reader's active-path order.
            .orderBy("active.active_position", "desc")
            .limit(1),
        );
      }
      const carried = [...(thinking ? [thinking] : []), ...pending.values()].toSorted(
        (left, right) => left.active_position - right.active_position,
      );
      const rows = new Map([[boundary.seq, boundaryRow]]);
      for (const batch of chunkItems(
        [...carried, ...window].filter((row) => row.event_seq !== boundary.seq),
        MODEL_CONTEXT_PAYLOAD_BATCH_SIZE,
      )) {
        for (const row of readRows(
          -1,
          projection.state.indexedSeq,
          batch.map((identity) => identity.event_seq),
        )) {
          rows.set(row.entry.seq, row);
        }
      }
      const hasModel = window.some((identity) => {
        const entry = rows.get(identity.event_seq)?.entry;
        return (
          (entry?.type === "model_change" && !isTranscriptArtifactProvider(entry.provider)) ||
          (entry?.type === "message" &&
            entry.message.role === "assistant" &&
            !isTranscriptArtifactProvider(entry.message.provider))
        );
      });
      // Without a model state in the window, inference may still depend on an old assistant.
      if (!hasModel) {
        return undefined;
      }
      const ids = new Set([...carried, ...window].map((row) => row.event_id));
      const entries: ContextEntry[] = [];
      for (const identity of [...carried, ...window]) {
        const entry = rows.get(identity.event_seq)?.entry;
        // Native duplicate-member semantics must agree with the recorded identity.
        if (!entry || entry.id !== identity.event_id || entry.type !== identity.event_type) {
          return undefined;
        }
        let placement: BackgroundResultPlacement | undefined;
        try {
          placement = readBackgroundResultPlacement(entry);
        } catch {
          return undefined;
        }
        // A window placement naming an already placed prefix result needs the full path.
        if (placement?.resultEntryIds.some((id) => !ids.has(id))) {
          return undefined;
        }
        entry.parentId = entries.at(-1)?.id ?? null;
        entries.push(entry);
      }
      if (reset) {
        // A reset window depends only on its own rows and the inherited thinking row; warm
        // refreshes reject later boundaries and placements, so receipts for those pages suffice.
        return { rows, entries, observedSeqs: [...carried, ...window].map((row) => row.event_seq) };
      }
      return {
        rows,
        entries,
        observedSeqs: readCompactedModelContextPageSequences(
          database,
          sessionId,
          start,
          projection.state.indexedSeq,
          window,
        ),
      };
    });
    // Stale projections keep the original read path; readers never reconcile the writer.
    return result.kind === "value" ? result.value : undefined;
  } catch (error) {
    // Cold storage retains the original reader's payload and error contract.
    if (error instanceof SessionTranscriptColdError) {
      return undefined;
    }
    throw error;
  }
}
