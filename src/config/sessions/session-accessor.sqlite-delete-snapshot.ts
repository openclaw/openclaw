import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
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

export function readSessionStateDeleteSnapshot(
  database: import("../../infra/sql-connection.js").EngineConnection,
  sessionId: string,
  cold?: ReturnType<typeof readSessionColdTranscript> | null,
): SessionStateDeleteSnapshot {
  const db = getNodeSqliteKysely<SessionStateDeleteSnapshotDatabase>(database);
  const target = db.selectNoFrom((eb) => eb.val(sessionId).as("session_id")).as("target");
  const snapshot = executeSqliteQueryTakeFirstSync(
    database,
    db
      .selectFrom(target)
      .leftJoin("session_windows as window", "window.session_id", "target.session_id")
      .leftJoin(
        "transcript_rewrite_watermarks as watermark",
        "watermark.session_id",
        "target.session_id",
      )
      .select([
        "window.session_key",
        "window.transcript_updated_at",
        "window.updated_at",
        "watermark.generation",
      ])
      .select((eb) => [
        eb
          .selectFrom("transcript_events")
          .select("seq")
          .whereRef("transcript_events.session_id", "=", "target.session_id")
          .orderBy("seq", "desc")
          .limit(1)
          .as("last_seq"),
        eb
          .selectFrom("trajectory_runtime_events")
          .select("seq")
          .whereRef("trajectory_runtime_events.session_id", "=", "target.session_id")
          .orderBy("seq", "desc")
          .limit(1)
          .as("trajectory_last_seq"),
        eb
          .selectFrom("acp_parent_stream_events")
          .select((inner) => inner.fn.countAll<number | bigint>().as("event_count"))
          .whereRef("acp_parent_stream_events.session_id", "=", "target.session_id")
          .as("acp_parent_stream_event_count"),
      ]),
  );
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
  const rows = executeSqliteQuerySync(
    database,
    db
      .selectFrom("session_windows as window")
      .leftJoin(
        "transcript_rewrite_watermarks as watermark",
        "watermark.session_id",
        "window.session_id",
      )
      .select([
        "window.session_id",
        "window.session_key",
        "window.transcript_updated_at",
        "window.updated_at",
        "watermark.generation",
      ])
      .select((eb) => [
        eb
          .selectFrom("transcript_events")
          .select("seq")
          .whereRef("transcript_events.session_id", "=", "window.session_id")
          .orderBy("seq", "desc")
          .limit(1)
          .as("last_seq"),
        eb
          .selectFrom("trajectory_runtime_events")
          .select("seq")
          .whereRef("trajectory_runtime_events.session_id", "=", "window.session_id")
          .orderBy("seq", "desc")
          .limit(1)
          .as("trajectory_last_seq"),
        eb
          .selectFrom("acp_parent_stream_events")
          .select((inner) => inner.fn.countAll<number | bigint>().as("event_count"))
          .whereRef("acp_parent_stream_events.session_id", "=", "window.session_id")
          .as("acp_parent_stream_event_count"),
      ])
      .where("window.session_id", "in", sqliteStringSet(uniqueIds)),
  ).rows;
  for (const row of rows) {
    snapshots.set(row.session_id, {
      acpParentStreamEventCount: sqliteNumber(row.acp_parent_stream_event_count ?? 0),
      generation: row.generation ?? null,
      lastSeq: row.last_seq ?? null,
      sessionKey: row.session_key ?? null,
      sessionUpdatedAt: row.updated_at ?? null,
      trajectoryLastSeq: row.trajectory_last_seq ?? null,
      transcriptUpdatedAt: row.transcript_updated_at ?? null,
    });
  }
  for (const sessionId of uniqueIds) {
    if (!snapshots.has(sessionId)) {
      snapshots.set(sessionId, readSessionStateDeleteSnapshot(database, sessionId));
    }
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
