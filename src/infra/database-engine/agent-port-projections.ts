import {
  MEMORY_EMBEDDING_CACHE_TABLE,
  MEMORY_INDEX_DERIVED_TABLES,
  MEMORY_INDEX_META_TABLE,
} from "../../../packages/memory-host-sdk/src/host/memory-schema-base.js";
import {
  compilePostgresSessionTranscriptFtsBatch,
  createSessionTranscriptFtsInserter,
} from "../../config/sessions/session-transcript-fts.js";
import type { TranscriptIndexEntry } from "../../config/sessions/session-transcript-projection-append.js";
import {
  prepareProjectionSource,
  prepareSessionTranscriptProjection,
  selectSessionTranscriptProjectionReadSelection,
} from "../../config/sessions/session-transcript-projection-rebuild.js";
import { TRANSCRIPT_INSERT_BATCH_SIZE } from "../../config/sessions/transcript-payload.js";
import { SESSION_USAGE_TABLES } from "../../state/openclaw-agent-session-usage-schema.js";
import { runSqliteImmediateTransactionSync } from "../sqlite-transaction.js";
import type { PortEndpoint } from "./port-types.js";

const PORT_FTS_BATCH_MAX_BYTES = 256 * 1024;

// Mirror jsonObjectFieldsForScan: validate before JSON enumeration and preserve exceptional raw text.
const POSTGRES_TRANSCRIPT_NAVIGATION_SQL = [
  "CASE",
  "WHEN navigation_json IS NOT NULL THEN (navigation_json::jsonb -> 'navigation')::text",
  "WHEN event_json IS NULL THEN '{}'::json::text",
  "WHEN coalesce(pg_input_is_valid(event_json, 'jsonb'), false) THEN CASE",
  "WHEN json_typeof(event_json::json) = 'object' THEN COALESCE((",
  "SELECT json_object_agg(field, value ORDER BY ordinal)",
  "FROM json_each(event_json::json) WITH ORDINALITY AS event_fields(field, value, ordinal)",
  "WHERE field IN ('type', 'id', 'parentId', 'targetId', 'appendParentId', 'appendMode')",
  "), '{}'::json)::text ELSE '{}'::json::text END",
  "ELSE event_json",
  "END",
].join(" ");

export const AGENT_PORT_PROJECTION_TABLES = [
  // Payload encoding and predicate materialization change across engines; absence keeps fallback exact.
  "session_transcript_active_event_facts",
  "session_transcript_fts_rows",
  "session_transcript_fts",
  "standing_intents_fts",
  // Keep chunk vectors and their identity in the verified copy, even when the cache evicted them.
  ...MEMORY_INDEX_DERIVED_TABLES.filter(
    (table) =>
      table !== MEMORY_EMBEDDING_CACHE_TABLE &&
      table !== MEMORY_INDEX_META_TABLE &&
      table !== "memory_index_chunks",
  ),
  // SQLite-only usage report rows; a SQLite destination rebuilds them from usage partitions.
  ...SESSION_USAGE_TABLES,
] as const;

/** Navigation rows stay exact; hot search is rebuilt and active facts remain unknown. */
export async function rebuildAgentPortProjections(target: PortEndpoint): Promise<void> {
  const sessions =
    target.engine === "sqlite"
      ? // sqlite-allow-raw -- Offline port enumeration; the transcript owner prepares each projection.
        target.db
          .prepare(`SELECT session_id FROM session_windows AS session
          WHERE NOT EXISTS (SELECT 1 FROM session_transcript_cold_archives AS archive
            WHERE archive.session_id = session.session_id) ORDER BY session_id`)
          .all()
      : (
          await target.db.query<{
            session_id: string;
            generation: string | null;
            transcript_updated_at: string | null;
          }>(`SELECT session.session_id, session.transcript_updated_at, rewrite.generation
            FROM session_windows AS session LEFT JOIN transcript_rewrite_watermarks AS rewrite
              ON rewrite.session_id = session.session_id
            WHERE NOT EXISTS (SELECT 1 FROM session_transcript_cold_archives AS archive
              WHERE archive.session_id = session.session_id) ORDER BY session.session_id`)
        ).rows;
  for (const session of sessions) {
    const sessionId = String(session.session_id);
    let plan: ReturnType<typeof prepareProjectionSource>;
    if (target.engine === "sqlite") {
      plan = prepareSessionTranscriptProjection(target.db, sessionId);
    } else {
      const navigationEvents = (
        await target.db.query<{ event_json: string; seq: string; created_at: string }>(
          "SELECT " +
            POSTGRES_TRANSCRIPT_NAVIGATION_SQL +
            " AS event_json, seq, created_at FROM transcript_events WHERE session_id = $1 ORDER BY seq",
          [sessionId],
        )
      ).rows.map((row) => ({
        event_json: row.event_json,
        seq: Number(row.seq),
        created_at: Number(row.created_at),
      }));
      const selection = selectSessionTranscriptProjectionReadSelection(navigationEvents);
      if (!selection) {
        continue;
      }
      const bodyRows =
        selection.visibleSeqs === undefined
          ? (
              await target.db.query<{ event_json: string; seq: string; created_at: string }>(
                "SELECT event_json, seq, created_at FROM transcript_events WHERE session_id = $1 ORDER BY seq",
                [sessionId],
              )
            ).rows
          : selection.visibleSeqs.length === 0
            ? []
            : (
                await target.db.query<{ event_json: string; seq: string; created_at: string }>(
                  "SELECT event_json, seq, created_at FROM transcript_events WHERE session_id = $1 AND seq = ANY($2::bigint[]) ORDER BY seq",
                  [sessionId, selection.visibleSeqs],
                )
              ).rows;
      const events = bodyRows.map((row) => ({
        event_json: row.event_json,
        seq: Number(row.seq),
        created_at: Number(row.created_at),
      }));
      const bySequence = new Map(events.map((row) => [row.seq, row]));
      plan = prepareProjectionSource({
        sessionId,
        transcriptGeneration: String(session.generation ?? "") || null,
        transcriptUpdatedAt:
          session.transcript_updated_at == null ? null : Number(session.transcript_updated_at),
        rows: (navigationOnly) => (navigationOnly ? navigationEvents : events),
        row: (seq) => bySequence.get(seq),
      });
    }
    if (!plan) {
      continue;
    }
    if (target.engine === "sqlite") {
      const db = target.db;
      const insertFts = createSessionTranscriptFtsInserter(db, sessionId);
      // The portable backup owns this offline target. Commit identities and FTS content
      // together without holding the transaction open while reading the next batch.
      const batch: TranscriptIndexEntry[] = [];
      let bytes = 0;
      const flush = () => {
        if (!batch.length) {
          return;
        }
        runSqliteImmediateTransactionSync(db, () => insertFts(batch), {
          operationLabel: "agent-port.rebuild-transcript-fts",
        });
        batch.length = 0;
        bytes = 0;
      };
      for (const row of plan.ftsRows) {
        const size = Buffer.byteLength(row.text);
        if (bytes + size > PORT_FTS_BATCH_MAX_BYTES) {
          flush();
        }
        batch.push(row);
        bytes += size;
        if (batch.length === TRANSCRIPT_INSERT_BATCH_SIZE || bytes >= PORT_FTS_BATCH_MAX_BYTES) {
          flush();
        }
      }
      flush();
    } else {
      // The port runs over the network, so each bounded batch costs one round trip, not one per row.
      let batch: TranscriptIndexEntry[] = [];
      const flush = async () => {
        if (batch.length === 0) {
          return;
        }
        const write = compilePostgresSessionTranscriptFtsBatch(sessionId, batch);
        batch = [];
        await target.db.query(write.sql, [...write.parameters]);
      };
      for (const row of plan.ftsRows) {
        batch.push(row);
        if (batch.length === TRANSCRIPT_INSERT_BATCH_SIZE) {
          await flush();
        }
      }
      await flush();
    }
  }
  // The command invokes the selected memory owner after publishing and releasing port custody.
  // The owner force-rebuilds from sources, reusing the preserved cache and compatible chunk vectors.
  const seed =
    "INSERT INTO memory_index_state (id, revision) VALUES (1, 0) ON CONFLICT (id) DO NOTHING";
  if (target.engine === "sqlite") {
    // sqlite-allow-raw -- Seed omitted derived state and rebuild the canonical external-content FTS.
    target.db.exec(
      `${seed}; INSERT INTO standing_intents_fts(standing_intents_fts) VALUES ('rebuild')`,
    );
  } else {
    await target.db.query(seed);
  }
}
