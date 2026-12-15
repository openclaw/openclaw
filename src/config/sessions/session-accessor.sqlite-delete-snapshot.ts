import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import { coerceRequiredSqliteNumber as sqliteNumber } from "../../infra/sqlite-number.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import type { SessionStateDeletePlan } from "./session-accessor.sqlite-archive-types.js";
import type { SessionStateDeleteSnapshot } from "./session-accessor.sqlite-delete-snapshot.types.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";

export function sqliteSessionStateDeleteSnapshotsEqual(
  left: SessionStateDeleteSnapshot,
  right: SessionStateDeleteSnapshot,
): boolean {
  return (
    left.acpParentStreamEventCount === right.acpParentStreamEventCount &&
    left.coldArchiveSha256 === right.coldArchiveSha256 &&
    left.generation === right.generation &&
    left.lastSeq === right.lastSeq &&
    left.sessionKey === right.sessionKey &&
    left.sessionUpdatedAt === right.sessionUpdatedAt &&
    left.trajectoryLastSeq === right.trajectoryLastSeq &&
    left.transcriptUpdatedAt === right.transcriptUpdatedAt
  );
}

type SessionStateDeleteSnapshotDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  | "acp_parent_stream_events"
  | "session_windows"
  | "trajectory_runtime_events"
  | "transcript_events"
  | "transcript_rewrite_watermarks"
>;

type SessionStateDeleteSnapshotRow = {
  acp_parent_stream_event_count: number | bigint | null;
  generation: number | null;
  last_seq: number | null;
  session_key: string | null;
  trajectory_last_seq: number | null;
  transcript_updated_at: number | null;
  updated_at: number | null;
};

const DELETE_SNAPSHOT_WINDOW_COLUMNS = [
  "window.session_key",
  "window.transcript_updated_at",
  "window.updated_at",
  "watermark.generation",
] as const;

function toSessionStateDeleteSnapshot(
  snapshot: SessionStateDeleteSnapshotRow | undefined,
  cold?: ReturnType<typeof readSessionColdTranscript> | null,
): SessionStateDeleteSnapshot {
  return {
    acpParentStreamEventCount: sqliteNumber(snapshot?.acp_parent_stream_event_count ?? 0),
    ...(cold !== undefined && { coldArchiveSha256: cold?.archive_sha256 ?? null }),
    generation: snapshot?.generation ?? cold?.generation ?? null,
    lastSeq: snapshot?.last_seq ?? cold?.last_seq ?? null,
    sessionKey: snapshot?.session_key ?? null,
    sessionUpdatedAt: snapshot?.updated_at ?? null,
    trajectoryLastSeq: snapshot?.trajectory_last_seq ?? null,
    transcriptUpdatedAt: snapshot?.transcript_updated_at ?? null,
  };
}

function selectDeleteSnapshotEventFacts<TB extends "target" | "window">(
  eb: import("kysely").ExpressionBuilder<
    SessionStateDeleteSnapshotDatabase & Record<TB, { session_id: string }>,
    TB | "window" | "watermark"
  >,
  sessionIdRef: `${TB}.session_id`,
) {
  return [
    eb
      .selectFrom("transcript_events")
      .select("seq")
      .whereRef("transcript_events.session_id", "=", sessionIdRef)
      .orderBy("seq", "desc")
      .limit(1)
      .as("last_seq"),
    eb
      .selectFrom("trajectory_runtime_events")
      .select("seq")
      .whereRef("trajectory_runtime_events.session_id", "=", sessionIdRef)
      .orderBy("seq", "desc")
      .limit(1)
      .as("trajectory_last_seq"),
    eb
      .selectFrom("acp_parent_stream_events")
      .select((inner) => inner.fn.countAll<number | bigint>().as("event_count"))
      .whereRef("acp_parent_stream_events.session_id", "=", sessionIdRef)
      .as("acp_parent_stream_event_count"),
  ];
}

export function readSessionStateDeleteSnapshot(
  database: import("../../infra/sql-connection.js").EngineConnection,
  sessionId: string,
  cold?: ReturnType<typeof readSessionColdTranscript> | null,
): SessionStateDeleteSnapshot {
  const db = getNodeSqliteKysely<SessionStateDeleteSnapshotDatabase>(database);
  const target = db.selectNoFrom((eb) => eb.val(sessionId).as("session_id")).as("target");
  const snapshot = readDeleteSnapshotRows(
    database,
    db
      .selectFrom(target)
      .leftJoin("session_windows as window", "window.session_id", "target.session_id")
      .leftJoin(
        "transcript_rewrite_watermarks as watermark",
        "watermark.session_id",
        "target.session_id",
      )
      .select(DELETE_SNAPSHOT_WINDOW_COLUMNS)
      .select((eb) => selectDeleteSnapshotEventFacts(eb, "target.session_id")),
  )[0];
  return toSessionStateDeleteSnapshot(snapshot, cold);
}

function readDeleteSnapshotRows<Row>(
  database: import("../../infra/sql-connection.js").EngineConnection,
  query: import("kysely").Compilable<Row>,
): Row[] {
  return executeSqliteQuerySync(database, query).rows;
}

/** Batch variant for callers whose candidate IDs come from session_windows in the same snapshot. */
export function readSessionStateDeleteSnapshots(
  database: import("../../infra/sql-connection.js").EngineConnection,
  sessionIds: readonly string[],
): Map<string, SessionStateDeleteSnapshot> {
  const snapshots = new Map<string, SessionStateDeleteSnapshot>();
  const uniqueIds = [...new Set(sessionIds)];
  if (uniqueIds.length === 0) {
    return snapshots;
  }
  const db = getNodeSqliteKysely<SessionStateDeleteSnapshotDatabase>(database);
  const rows = readDeleteSnapshotRows(
    database,
    db
      .selectFrom("session_windows as window")
      .leftJoin(
        "transcript_rewrite_watermarks as watermark",
        "watermark.session_id",
        "window.session_id",
      )
      .select(["window.session_id", ...DELETE_SNAPSHOT_WINDOW_COLUMNS])
      .select((eb) => selectDeleteSnapshotEventFacts(eb, "window.session_id"))
      .where("window.session_id", "in", sqliteStringSet(uniqueIds)),
  );
  for (const row of rows) {
    snapshots.set(row.session_id, toSessionStateDeleteSnapshot(row));
  }
  return snapshots;
}

export function planSessionStateDeleteIfUnreferenced(params: {
  archiveTranscript?: boolean;
  reclaimCold?: boolean;
  archiveDirectory: string;
  database: Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">;
  reason?: "deleted" | "reset";
  referencedSessionIds: ReadonlySet<string>;
  sessionId: string;
}): SessionStateDeletePlan | null {
  if (params.referencedSessionIds.has(params.sessionId)) {
    return null;
  }
  const cold = readSessionColdTranscript(params.database.db, params.sessionId);
  const durable = typeof readOpenClawAgentDatabaseIdentity(params.database).identity === "string";
  const archiveTranscript = params.archiveTranscript !== false && durable;
  const reclaimCold = params.reclaimCold && durable;
  if (cold && !reclaimCold) {
    return null;
  }
  return {
    agentId: params.database.agentId,
    archiveDirectory: params.archiveDirectory,
    archiveTranscript: archiveTranscript && cold?.storage !== "file",
    databasePath: params.database.path,
    reason: params.reason ?? "deleted",
    sessionId: params.sessionId,
    snapshot: readSessionStateDeleteSnapshot(
      params.database.db,
      params.sessionId,
      reclaimCold ? (cold ?? null) : undefined,
    ),
  };
}
