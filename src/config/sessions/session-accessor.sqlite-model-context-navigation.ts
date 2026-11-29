import {
  BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
  readBackgroundResultPlacement,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { isTranscriptArtifactProvider } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import { isSystemPromptUpdateBoundary } from "../../../packages/agent-core/src/operator-messages.js";
import {
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { chunkItems } from "../../utils/chunk-items.js";
import {
  getActiveTranscriptKysely,
  readCurrentProjectionSnapshot,
} from "./session-accessor.sqlite-projection-read.js";
import type { resolveSqliteTranscriptReadScope } from "./session-accessor.sqlite-read-scope.js";
import { readLatestActiveBoundaryMetadata } from "./session-accessor.sqlite-reset-window.js";
import type { ModelContextNavigationRow } from "./session-model-context-pages.js";
import type { ContextEntry } from "./session-model-context-window.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import type { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";

export const MODEL_CONTEXT_PAYLOAD_BATCH_SIZE = 400;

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
      // Absent boundaries still need exact prefix byte costs; compaction keeps #201972's
      // unfenced scope.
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
      const kysely = getActiveTranscriptKysely(database);
      const keepId = boundaryRow.entry.firstKeptEntryId;
      // A reset keeps only its paired lines before the boundary and retires pending results,
      // so its read starts at the kept window; older history supplies only inherited state.
      const reset = boundary.event_type === "reset";
      let windowStart = 0;
      if (reset) {
        const kept =
          keepId === undefined
            ? { active_position: boundary.active_position }
            : executeSqliteQueryTakeFirstSync(
                database.db,
                kysely
                  .selectFrom("transcript_event_identities as identity")
                  .innerJoin("session_transcript_active_events as active", (join) =>
                    join
                      .onRef("active.session_id", "=", "identity.session_id")
                      .onRef("active.event_seq", "=", "identity.seq"),
                  )
                  .select("active.active_position")
                  .where("identity.session_id", "=", resolved.sessionId)
                  .where("identity.event_id", "=", keepId),
              );
        // Unknown/off-branch keep markers retain the canonical reader's behavior.
        if (!kept || kept.active_position > boundary.active_position) {
          return undefined;
        }
        windowStart = kept.active_position;
      }
      const metadata = Array.from(
        iterateSqliteQuerySync(
          database.db,
          kysely
            .selectFrom("session_transcript_active_events as active")
            .leftJoin("transcript_event_identities as identity", (join) =>
              join
                .onRef("identity.session_id", "=", "active.session_id")
                .onRef("identity.seq", "=", "active.event_seq"),
            )
            .leftJoin("session_transcript_active_event_facts as facts", (join) =>
              join
                .onRef("facts.session_id", "=", "active.session_id")
                .onRef("facts.seq", "=", "active.event_seq"),
            )
            .select([
              "active.active_position",
              "active.event_seq",
              "active.context_eligible",
              "identity.event_id",
              "identity.event_type",
              "facts.dependency_navigation_json",
            ])
            .where("active.session_id", "=", resolved.sessionId)
            .where("active.active_position", ">=", windowStart)
            .$if(fence !== undefined, (query) =>
              query.where("active.event_seq", "<=", fence!.beforeRawSeq),
            )
            .orderBy("active.active_position", "asc"),
        ),
      );
      if (fence) {
        // The current path certifies the fenced prefix only while the admitted entry directly
        // extends the row written just before it (the leaf the canonical fenced read selects)
        // and no row written after admission sits inside the window's ancestry; a sibling
        // append, rewrite, branch or forward-linked side entry keeps the canonical reader.
        if (metadata.some((row, index) => row.active_position !== windowStart + index)) {
          return undefined;
        }
        const admitted = metadata.pop();
        const parent = metadata.at(-1);
        if (
          admitted?.event_seq !== fence.beforeRawSeq ||
          admitted.event_id !== fence.admission.entryId ||
          parent?.event_seq !== fence.beforeRawSeq - 1 ||
          parent.event_id !== fence.admission.effectiveParentId
        ) {
          return undefined;
        }
      }
      // Missing identities cannot place the window; missing dependency facts cannot
      // certify what a compaction prefix omits. A reset window has no omitted prefix.
      if (
        metadata.some(
          (row) =>
            row.event_id === null ||
            row.event_type === null ||
            (!reset && row.dependency_navigation_json === null),
        )
      ) {
        return undefined;
      }
      const boundaryIndex = metadata.findIndex((row) => row.event_seq === boundary.seq);
      const start = reset
        ? 0
        : keepId === undefined
          ? boundaryIndex
          : metadata.findIndex((row) => row.event_id === keepId);
      // Unknown/off-branch keep markers retain the canonical reader's behavior.
      if (boundaryIndex < 0 || (!reset && start <= 0) || start > boundaryIndex) {
        return undefined;
      }
      const prefix = metadata.slice(0, start);
      for (const row of prefix) {
        // Excluded prefix messages may own pending results, including duplicate-key imports.
        if (row.event_type === "message" && row.context_eligible === 0) {
          return undefined;
        }
        if (row.dependency_navigation_json !== "{}") {
          // SAFETY: Stored dependency navigation is produced by the transcript facts owner.
          const entry = JSON.parse(row.dependency_navigation_json!) as ContextEntry;
          // Placements and prompt restarts can affect entries outside this window.
          if (
            entry.type === "custom" &&
            (isSystemPromptUpdateBoundary(entry) ||
              entry.customType === BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE)
          ) {
            return undefined;
          }
        }
      }
      const window = metadata.slice(start);
      const rows = new Map([[boundary.seq, boundaryRow]]);
      for (const batch of chunkItems(
        window.filter((row) => row.event_seq !== boundary.seq),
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
      const hasModel = [...rows.values()].some(
        ({ entry }) =>
          (entry.type === "model_change" && !isTranscriptArtifactProvider(entry.provider)) ||
          (entry.type === "message" &&
            entry.message.role === "assistant" &&
            !isTranscriptArtifactProvider(entry.message.provider)),
      );
      // Without a model state in the window, inference may still depend on an old assistant.
      if (!hasModel) {
        return undefined;
      }
      // Placed results the window references must be in the window; a reset retires pending
      // results, so an older reference keeps the canonical reader.
      if (reset) {
        const windowIds = new Set(window.map((row) => row.event_id));
        for (const { entry } of rows.values()) {
          if (
            readBackgroundResultPlacement(entry)?.resultEntryIds.some((id) => !windowIds.has(id))
          ) {
            return undefined;
          }
        }
      }
      const inheritsThinking = !window.some((row) => row.event_type === "thinking_level_change");
      if (reset && inheritsThinking) {
        // The indexed lookup below answers "no older thinking change" only when every older
        // current-path row has its identity; a missing one (including a duplicate imported
        // id, whose identity points at the first row) keeps the canonical reader.
        const gap = executeSqliteQueryTakeFirstSync(
          database.db,
          kysely
            .selectFrom("session_transcript_active_events as active")
            .leftJoin("transcript_event_identities as identity", (join) =>
              join
                .onRef("identity.session_id", "=", "active.session_id")
                .onRef("identity.seq", "=", "active.event_seq"),
            )
            .select("active.event_seq")
            .where("active.session_id", "=", resolved.sessionId)
            .where("active.active_position", "<", windowStart)
            .where("identity.seq", "is", null)
            .limit(1),
        );
        if (gap) {
          return undefined;
        }
      }
      const thinking = !inheritsThinking
        ? undefined
        : reset
          ? executeSqliteQueryTakeFirstSync(
              database.db,
              kysely
                .selectFrom("transcript_event_identities as identity")
                .innerJoin("session_transcript_active_events as active", (join) =>
                  join
                    .onRef("active.session_id", "=", "identity.session_id")
                    .onRef("active.event_seq", "=", "identity.seq"),
                )
                .select(["active.event_seq", "identity.event_id", "identity.event_type"])
                .where("identity.session_id", "=", resolved.sessionId)
                .where("identity.event_type", "=", "thinking_level_change")
                .where("active.active_position", "<", windowStart)
                // Match the canonical reader's active-path order.
                .orderBy("active.active_position", "desc")
                .limit(1),
            )
          : prefix.findLast((row) => row.event_type === "thinking_level_change");
      if (thinking) {
        for (const row of readRows(thinking.event_seq - 1, thinking.event_seq)) {
          rows.set(row.entry.seq, row);
        }
      }
      const entries: ContextEntry[] = [];
      for (const identity of thinking ? [thinking, ...window] : window) {
        const entry = rows.get(identity.event_seq)?.entry;
        // Native duplicate-member semantics must agree with the recorded identity.
        if (!entry || entry.id !== identity.event_id || entry.type !== identity.event_type) {
          return undefined;
        }
        entry.parentId = entries.at(-1)?.id ?? null;
        entries.push(entry);
      }
      return {
        rows,
        entries,
        // A reset window depends only on its own rows and the inherited thinking row; warm
        // refreshes reject later boundaries and placements, so receipts for those pages suffice.
        observedSeqs: (thinking ? [thinking, ...metadata] : metadata).map((row) => row.event_seq),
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
