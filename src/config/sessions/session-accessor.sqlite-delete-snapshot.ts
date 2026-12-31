import { statSync } from "node:fs";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import { coerceRequiredSqliteNumber as sqliteNumber } from "../../infra/sqlite-number.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import { trajectoryLogPath } from "../../trajectory/runtime-log.js";
import type { SessionStateDeletePlan } from "./session-accessor.sqlite-archive-types.js";
import type { SessionStateDeleteSnapshot } from "./session-accessor.sqlite-delete-snapshot.types.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { parseSqliteSessionEntryRecord } from "./session-entry-json.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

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
    left.trajectoryLogRevision === right.trajectoryLogRevision &&
    left.transcriptUpdatedAt === right.transcriptUpdatedAt
  );
}

type SessionStateDeleteSnapshotDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  | "acp_parent_stream_events"
  | "session_nodes"
  | "session_windows"
  | "trajectory_runtime_events"
  | "transcript_events"
  | "transcript_rewrite_watermarks"
>;

function readSessionStateDeleteSnapshotRows(
  database: EngineConnection,
  target: import("kysely").AliasedSelectQueryBuilder<{ session_id: string }, "target">,
) {
  const db = getTranscriptKysely<SessionStateDeleteSnapshotDatabase>(database);
  return executeSqliteQuerySync(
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
        "target.session_id",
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
  ).rows;
}

function toSessionStateDeleteSnapshot(
  database: EngineConnection,
  snapshot: ReturnType<typeof readSessionStateDeleteSnapshotRows>[number] | undefined,
  cold?: ReturnType<typeof readSessionColdTranscript> | null,
): SessionStateDeleteSnapshot {
  const path = !isPostgresSqlConnection(database) && database.location();
  const log =
    path && snapshot
      ? statSync(trajectoryLogPath(path, snapshot.session_id), {
          bigint: true,
          throwIfNoEntry: false,
        })
      : undefined;
  return {
    ...(log && { trajectoryLogRevision: `${log.ino}:${log.size}:${log.mtimeNs}` }),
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

export function isPrivateSessionState(
  database: Pick<OpenClawAgentDatabase, "db">,
  snapshot: Pick<SessionStateDeleteSnapshot, "sessionKey">,
): boolean {
  if (snapshot.sessionKey === null) {
    return false;
  }
  const row = executeSqliteQueryTakeFirstSync(
    database.db,
    getTranscriptKysely<SessionStateDeleteSnapshotDatabase>(database.db)
      .selectFrom("session_nodes")
      .select("entry_json")
      .where("session_key", "=", snapshot.sessionKey),
  );
  return row !== undefined && parseSqliteSessionEntryRecord(row)?.privateSession === true;
}

export function readSessionStateDeleteSnapshot(
  database: EngineConnection,
  sessionId: string,
  cold?: ReturnType<typeof readSessionColdTranscript> | null,
): SessionStateDeleteSnapshot {
  const db = getTranscriptKysely<SessionStateDeleteSnapshotDatabase>(database);
  const target = db.selectNoFrom((eb) => eb.val(sessionId).as("session_id")).as("target");
  return toSessionStateDeleteSnapshot(
    database,
    readSessionStateDeleteSnapshotRows(database, target)[0],
    cold,
  );
}

/** Batch variant for callers whose candidate IDs come from session_windows in the same snapshot. */
export function readSessionStateDeleteSnapshots(
  database: EngineConnection,
  sessionIds: readonly string[],
): Map<string, SessionStateDeleteSnapshot> {
  const snapshots = new Map<string, SessionStateDeleteSnapshot>();
  const uniqueIds = [...new Set(sessionIds)];
  if (uniqueIds.length === 0) {
    return snapshots;
  }
  const db = getTranscriptKysely<SessionStateDeleteSnapshotDatabase>(database);
  const target = db
    .selectFrom("session_windows")
    .select("session_id")
    .where("session_id", "in", sqliteStringSet(uniqueIds))
    .as("target");
  for (const row of readSessionStateDeleteSnapshotRows(database, target)) {
    snapshots.set(row.session_id, toSessionStateDeleteSnapshot(database, row));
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
  const snapshot = readSessionStateDeleteSnapshot(
    params.database.db,
    params.sessionId,
    reclaimCold ? (cold ?? null) : undefined,
  );
  return {
    agentId: params.database.agentId,
    archiveDirectory: params.archiveDirectory,
    archiveTranscript:
      archiveTranscript &&
      cold?.storage !== "file" &&
      !isPrivateSessionState(params.database, snapshot),
    databasePath: params.database.path,
    reason: params.reason ?? "deleted",
    sessionId: params.sessionId,
    snapshot,
  };
}
