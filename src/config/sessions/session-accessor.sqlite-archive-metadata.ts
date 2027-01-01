import {
  encodeSqliteStringSet,
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
  sqliteStringSetEntries,
} from "../../infra/kysely-sync.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";

type ArchiveDatabase = Pick<DB, "session_transcript_archives">;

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
  logicalAgentId?: string,
) {
  return readTranscriptArchiveRows(database, logicalAgentId, [], archiveNames, false).map(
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
  const kysely = getNodeSqliteKysely<ArchiveDatabase>(db);
  const selected = sqliteStringSet(selectors);
  // archive_name is stored after archive_blob, so a table scan reads every blob. CROSS JOIN
  // keeps the requested names outer, so each seeks the unique archive_name index whatever the
  // planner statistics say; with IN, stale or full-list estimates choose the scan.
  const identities = kysely
    .selectFrom(
      sqliteStringSetEntries(encodeSqliteStringSet([...new Set(archiveNames)])).as("name"),
    )
    .crossJoin("session_transcript_archives")
    .whereRef("archive_name", "=", "name.value")
    .select((expression) => [
      "archive_name as archiveName",
      "session_id as sessionId",
      "session_key as sessionKey",
      expression.lit(0).as("createdAt"),
    ]);
  const query = kysely
    .selectFrom("session_transcript_archives")
    .select((expression) => [
      "archive_name as archiveName",
      "session_id as sessionId",
      "session_key as sessionKey",
      (ordered ? expression.ref("created_at") : expression.lit(0)).as("createdAt"),
    ])
    .$if(ordered, (ordering) => ordering.orderBy("created_at").orderBy("session_id"))
    .where((expression) =>
      expression.or([
        ...(selectors.length > 0
          ? [expression("session_id", "in", selected), expression("session_key", "in", selected)]
          : []),
        ...(archiveNames.length > 0
          ? [expression("archive_name", "in", sqliteStringSet(archiveNames))]
          : []),
      ]),
    );
  const rows = executeSqliteQuerySync(
    db,
    ordered || selectors.length > 0 ? query : identities,
  ).rows;
  return rows
    .map((row) =>
      Object.assign(row, { agentId: resolveAgentIdFromSessionKey(row.sessionKey, agentId) }),
    )
    .filter((row) => logicalAgentId === undefined || row.agentId === logicalAgentId);
}
