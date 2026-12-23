import type { Compilable, ExpressionBuilder } from "kysely";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";

// Below this many requested names or selectors, the unique-name lookup reads only the matching
// rows, which is cheaper than scanning every archive date from the retention index.
const INDEXED_ARCHIVE_DATES_MIN_SELECTION = 8;

type ArchiveDatabase = {
  session_transcript_archives: DB["session_transcript_archives"] & { rowid: number };
};

export function listTranscriptArchivesFromDatabase(
  database: Pick<OpenClawAgentDatabase, "db" | "agentId">,
  logicalAgentId: string | undefined,
  selectors: readonly string[],
  archiveNames: readonly string[],
) {
  return readTranscriptArchiveRows(database, logicalAgentId, selectors, archiveNames, true);
}

export function listTranscriptArchiveIdentitiesFromDatabase(
  database: Pick<OpenClawAgentDatabase, "db" | "agentId">,
  archiveNames: readonly string[],
) {
  return readTranscriptArchiveRows(database, undefined, [], archiveNames, false).map(
    ({ createdAt: _unread, ...archive }) => archive,
  );
}

function readTranscriptArchiveRows(
  { db, agentId }: Pick<OpenClawAgentDatabase, "db" | "agentId">,
  logicalAgentId: string | undefined,
  selectors: readonly string[],
  archiveNames: readonly string[],
  ordered: boolean,
) {
  if (!tableExists(db, "session_transcript_archives")) {
    return [];
  }
  const selected = sqliteStringSet(selectors);
  const matches = (expression: ExpressionBuilder<ArchiveDatabase, "session_transcript_archives">) =>
    expression.or([
      ...(selectors.length > 0
        ? [
            expression("session_transcript_archives.session_id", "in", selected),
            expression("session_transcript_archives.session_key", "in", selected),
          ]
        : []),
      ...(archiveNames.length > 0
        ? [
            expression(
              "session_transcript_archives.archive_name",
              "in",
              sqliteStringSet(archiveNames),
            ),
          ]
        : []),
    ]);
  const kysely = getNodeSqliteKysely<ArchiveDatabase>(db);
  const query: Compilable<{
    archiveName: string;
    sessionId: string;
    sessionKey: string;
    createdAt: number;
  }> =
    ordered &&
    !isPostgresSqlConnection(db) &&
    selectors.length + archiveNames.length >= INDEXED_ARCHIVE_DATES_MIN_SELECTION
      ? // created_at is stored after archive_blob, so reading it from the table walks every
        // blob. A materialized scan of the archive table only needs rowid and created_at,
        // which the retention index covers; the outer read stops before the blob.
        kysely
          .with(
            (cte) => cte("archive_dates").materialized(),
            (dates) =>
              dates
                .selectFrom("session_transcript_archives")
                .select(["rowid as archiveRowId", "created_at as createdAt"]),
          )
          .selectFrom("session_transcript_archives")
          .innerJoin(
            "archive_dates",
            "archive_dates.archiveRowId",
            "session_transcript_archives.rowid",
          )
          .select([
            "session_transcript_archives.archive_name as archiveName",
            "session_transcript_archives.session_id as sessionId",
            "session_transcript_archives.session_key as sessionKey",
            "archive_dates.createdAt",
          ])
          .where(matches)
          .orderBy("archive_dates.createdAt")
          .orderBy("session_transcript_archives.session_id")
      : kysely
          .selectFrom("session_transcript_archives")
          .select((expression) => [
            "archive_name as archiveName",
            "session_id as sessionId",
            "session_key as sessionKey",
            (ordered ? expression.ref("created_at") : expression.lit(0)).as("createdAt"),
          ])
          .$if(ordered, (ordering) => ordering.orderBy("created_at").orderBy("session_id"))
          .where(matches);
  const rows = executeSqliteQuerySync(db, query).rows;
  return rows
    .map((row) =>
      Object.assign(row, { agentId: resolveAgentIdFromSessionKey(row.sessionKey, agentId) }),
    )
    .filter((row) => logicalAgentId === undefined || row.agentId === logicalAgentId);
}
