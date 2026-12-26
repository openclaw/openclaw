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
import { logicalTranscriptRowsSql } from "../../config/sessions/transcript-v2-reads.js";
import { SESSION_USAGE_TABLES } from "../../state/openclaw-agent-session-usage-schema.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { runSqliteImmediateTransactionSync } from "../sqlite-transaction.js";
import type { PortEndpoint, PortRow } from "./port-types.js";

const PORT_FTS_BATCH_MAX_BYTES = 256 * 1024;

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
  "session_transcript_active_event_facts",
  "session_transcript_fts_rows",
  "session_transcript_fts",
  "standing_intents_fts",
  ...MEMORY_INDEX_DERIVED_TABLES.filter(
    (table) =>
      table !== MEMORY_EMBEDDING_CACHE_TABLE &&
      table !== MEMORY_INDEX_META_TABLE &&
      table !== "memory_index_chunks",
  ),
  ...SESSION_USAGE_TABLES,
] as const;

async function readPortRows(
  target: PortEndpoint,
  query: string,
  values: readonly string[] = [],
): Promise<PortRow[]> {
  return target.engine === "postgres"
    ? (await target.db.query<PortRow>(query, [...values])).rows
    : /* sqlite-allow-raw: offline port reads; the caller supplies only fixed SQL. */ target.db
        .prepare(query.replaceAll("$", "?"))
        .all(...values);
}

async function readForkSessions(target: PortEndpoint): Promise<ReadonlySet<string> | undefined> {
  const present =
    target.engine === "sqlite"
      ? tableExists(target.db, "transcript_v2_ranges")
      : (
          await readPortRows(
            target,
            "SELECT 1 AS present WHERE to_regclass('transcript_v2_ranges') IS NOT NULL",
          )
        ).length > 0;
  if (!present) {
    return undefined;
  }
  const rows = await readPortRows(target, "SELECT DISTINCT session_id FROM transcript_v2_ranges");
  return new Set(rows.flatMap(({ session_id: id }) => (typeof id === "string" ? [id] : [])));
}

/** Messages to index while visiting a fork: its own, and those of archived chats, which are not visited. */
async function readForkIndexOwners(
  target: PortEndpoint,
  sessionId: string,
): Promise<ReadonlyMap<string, { owner: string; archived: boolean }>> {
  const rows = await readPortRows(
    target,
    "SELECT event_id, session_id, 0 AS archived FROM transcript_event_identities WHERE session_id = $1 " +
      "UNION ALL SELECT identity.event_id, identity.session_id, 1 AS archived FROM transcript_v2_ranges AS shared " +
      "JOIN transcript_event_identities AS identity ON identity.session_id = shared.owner_id " +
      "AND identity.seq >= shared.first_seq AND identity.seq < shared.end_seq " +
      "WHERE shared.session_id = $1 AND EXISTS (SELECT 1 FROM session_transcript_cold_archives AS archive " +
      "WHERE archive.session_id = shared.owner_id)",
    [sessionId],
  );
  return new Map(
    rows.flatMap(({ event_id: message, session_id: owner, archived }) =>
      typeof message === "string" && typeof owner === "string"
        ? [[message, { owner, archived: Number(archived) === 1 }] as const]
        : [],
    ),
  );
}

export async function rebuildAgentPortProjections(target: PortEndpoint): Promise<void> {
  const forks = await readForkSessions(target);
  const transcriptRows = forks
    ? `${logicalTranscriptRowsSql("transcript_events")} AS transcript_events`
    : "transcript_events";
  const sessions =
    target.engine === "sqlite"
      ? target.db /* sqlite-allow-raw -- Offline port enumeration; the transcript owner prepares each projection. */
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
  const indexedForArchived = new Set<string>();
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
            ` AS event_json, seq, created_at FROM ${transcriptRows} WHERE session_id = $1 ORDER BY seq`,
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
                `SELECT event_json, seq, created_at FROM ${transcriptRows} WHERE session_id = $1 ORDER BY seq`,
                [sessionId],
              )
            ).rows
          : selection.visibleSeqs.length === 0
            ? []
            : (
                await target.db.query<{ event_json: string; seq: string; created_at: string }>(
                  `SELECT event_json, seq, created_at FROM ${transcriptRows} WHERE session_id = $1 AND seq = ANY($2::bigint[]) ORDER BY seq`,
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
    const owners = forks?.has(sessionId) ? await readForkIndexOwners(target, sessionId) : undefined;
    let batch: TranscriptIndexEntry[] = [];
    let batchOwner = sessionId;
    let bytes = 0;
    const flush = async () => {
      const entries = batch;
      batch = [];
      bytes = 0;
      if (!entries.length) {
        return;
      }
      if (target.engine === "sqlite") {
        const db = target.db;
        runSqliteImmediateTransactionSync(
          db,
          () => createSessionTranscriptFtsInserter(db, batchOwner)(entries),
          { operationLabel: "agent-port.rebuild-transcript-fts" },
        );
        return;
      }
      const write = compilePostgresSessionTranscriptFtsBatch(batchOwner, entries);
      await target.db.query(write.sql, [...write.parameters]);
    };
    for (const row of plan.ftsRows) {
      const stored = owners ? owners.get(row.messageId) : { owner: sessionId, archived: false };
      if (!stored) {
        continue;
      }
      const { owner } = stored;
      if (stored.archived) {
        const key = JSON.stringify([owner, row.messageId]);
        if (indexedForArchived.has(key)) {
          continue;
        }
        indexedForArchived.add(key);
      }
      const size = Buffer.byteLength(row.text);
      if (owner !== batchOwner || bytes + size > PORT_FTS_BATCH_MAX_BYTES) {
        await flush();
        batchOwner = owner;
      }
      batch.push(row);
      bytes += size;
      if (batch.length === TRANSCRIPT_INSERT_BATCH_SIZE || bytes >= PORT_FTS_BATCH_MAX_BYTES) {
        await flush();
      }
    }
    await flush();
  }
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
