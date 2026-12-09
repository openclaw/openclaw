import { setImmediate as yieldToGateway } from "node:timers/promises";
import { expressionBuilder, type Expression } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
export type TranscriptIndexMaintenanceStatus = {
  sessionIds: string[];
  hasMore: boolean;
  traversalComplete: boolean;
  /** Clean fast receipts need no traversal history. */
  traversal?: { schemaVersion: number; completedTraversals: number };
};

/** Bound one pass even when foreign commits keep restarting admission. */
export async function drainTranscriptIndexStatus<Status extends TranscriptIndexMaintenanceStatus>(
  maintain: () => Promise<Status>,
  previousTraversal?: TranscriptIndexMaintenanceStatus["traversal"],
): Promise<Status> {
  let traversal = previousTraversal;
  for (let batch = 0; ; batch++) {
    const result = await maintain();
    const completedElsewhere =
      result.traversal &&
      traversal &&
      result.traversal.schemaVersion === traversal.schemaVersion &&
      result.traversal.completedTraversals > traversal.completedTraversals;
    // Schema changes and native-owner counter resets start a fresh observation window.
    traversal = result.traversal;
    if (completedElsewhere) {
      return { ...result, traversalComplete: true };
    }
    // At most 4,096 candidates per pass; the existing reconcile cadence resumes the cursor.
    if (!result.hasMore || result.traversalComplete || batch === 31) {
      return result;
    }
    await yieldToGateway();
  }
}

type TranscriptIndexMaintenanceDatabase = Pick<
  DB,
  | "session_windows"
  | "session_transcript_active_events"
  | "session_transcript_cold_archives"
  | "session_transcript_index_state"
  | "transcript_events"
>;

/** Maintenance checks the saved position bounds with index seeks. */
export function hasInvalidProjectionPositions(
  db: EngineConnection,
  sessionId: string | Expression<string>,
  eventCount: Expression<number | null>,
  messageCount: Expression<number | null>,
) {
  const kysely = getNodeSqliteKysely<TranscriptIndexMaintenanceDatabase>(db);
  const eb = expressionBuilder<TranscriptIndexMaintenanceDatabase>();
  const active = kysely
    .selectFrom("session_transcript_active_events")
    .select("session_id")
    .where("session_id", "=", sessionId);
  return eb.and([
    eb.or([
      eb.and([eb(eventCount, ">", 0), eb.not(eb.exists(active.where("active_position", "=", 0)))]),
      eb.exists(active.where("active_position", ">=", eventCount)),
      eb.exists(active.where("message_position", ">=", messageCount)),
    ]),
    // Cold bodies cannot serve a hot rebuild. Restore owns making them available again.
    eb.not(
      eb.exists(
        kysely
          .selectFrom("session_transcript_cold_archives")
          .select("session_id")
          .where("session_id", "=", sessionId),
      ),
    ),
  ]);
}

// Native synchronous SDK callbacks and operator maintenance retain their owning connection.
// Runtime disk reconciliation consumes the publication worker's maintained facts.
function selectSessionsNeedingTranscriptIndexReconcile(db: EngineConnection) {
  const kysely = getNodeSqliteKysely<TranscriptIndexMaintenanceDatabase>(db);
  return (
    kysely
      .selectFrom("session_windows")
      .innerJoin("transcript_events as latest", (join) =>
        join
          .onRef("latest.session_id", "=", "session_windows.session_id")
          .on((eb) =>
            eb(
              "latest.seq",
              "=",
              eb
                .selectFrom("transcript_events as candidate")
                .select("candidate.seq")
                .whereRef("candidate.session_id", "=", "session_windows.session_id")
                .orderBy("candidate.seq", "desc")
                .limit(1),
            ),
          ),
      )
      .leftJoin(
        "session_transcript_index_state as st",
        "st.session_id",
        "session_windows.session_id",
      )
      .select("session_windows.session_id")
      .where((eb) =>
        eb.or([
          eb(eb.fn.coalesce("st.needs_rebuild", eb.val(1)), "!=", 0),
          eb("latest.seq", ">", eb.fn.coalesce("st.indexed_seq", eb.val(-1))),
          eb.and([
            // A clean store has no pending rows; check once before per-session probes.
            eb.exists(
              eb
                .selectFrom("session_transcript_active_events as any_pending")
                .select("any_pending.session_id")
                .where("any_pending.context_eligible", "is", null)
                .limit(1),
            ),
            eb.exists(
              eb
                .selectFrom("session_transcript_active_events as pending")
                .select("pending.session_id")
                .whereRef("pending.session_id", "=", "session_windows.session_id")
                .where("pending.context_eligible", "is", null),
            ),
          ]),
          hasInvalidProjectionPositions(
            db,
            eb.ref("session_windows.session_id"),
            eb.ref("st.active_event_count"),
            eb.ref("st.active_message_count"),
          ),
        ]),
      )
      // Ordering keeps the session-window scan and one latest-row index seek per session.
      // Without it, SQLite can scan every transcript row even for an existence check.
      .orderBy("session_windows.session_id")
  );
}

/**
 * Sessions whose index needs reconcile work: flagged rebuilds, transcripts
 * that gained rows without index state (doctor imports), and watermarks
 * behind the newest row. Ordered for deterministic reconcile passes.
 */
export function listSessionsNeedingTranscriptIndexReconcile(
  db: EngineConnection,
  limit?: number,
): string[] {
  const query = selectSessionsNeedingTranscriptIndexReconcile(db);
  const rows = executeSqliteQuerySync(db, limit === undefined ? query : query.limit(limit)).rows;
  return rows.flatMap((row) => (typeof row.session_id === "string" ? [row.session_id] : []));
}
