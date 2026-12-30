import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly-open.js";
import { withScopedOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly-scope.js";
import { readSessionBranchSummaries } from "./session-accessor.sqlite-branch-summaries.js";
import type {
  SessionBranchSummaryReadRequest,
  SessionBranchSummaryWorkerResult,
} from "./session-accessor.sqlite-branches.js";
import { readSessionEntryIdentity } from "./session-accessor.sqlite-entry-read.js";
import { readSessionTranscriptHotWatermark } from "./session-accessor.sqlite-transcript-watermark-read.js";

export function readSessionBranchSnapshot(
  database: OpenClawAgentReadOnlyDatabase,
  request: Pick<SessionBranchSummaryReadRequest, "sessionKey" | "previous" | "paged">,
): SessionBranchSummaryWorkerResult {
  return runSqliteReadSnapshotSync<SessionBranchSummaryWorkerResult>(
    database.db,
    () => {
      const databaseIdentity = readOpenClawAgentDatabaseIdentity(database).identity;
      const entry = readSessionEntryIdentity(database, request.sessionKey);
      if (!entry?.sessionId) {
        return { status: "missing-session" };
      }
      const watermark = readSessionTranscriptHotWatermark(database, entry.sessionId, {
        requireHot: true,
      });
      const previous = request.previous;
      const cached =
        previous?.source?.sessionId === entry.sessionId &&
        previous.source.databaseIdentity === databaseIdentity &&
        previous.generation === watermark.generation &&
        previous.maxSeq !== null &&
        watermark.maxSeq !== null &&
        (previous.scan ? previous.maxSeq < watermark.maxSeq : previous.maxSeq <= watermark.maxSeq)
          ? previous
          : undefined;
      const summaries =
        cached?.maxSeq === watermark.maxSeq && !cached.scan && !cached.headlineSearch
          ? cached
          : readSessionBranchSummaries(
              database,
              entry.sessionId,
              cached,
              request.paged ? watermark.maxSeq : undefined,
            );
      const progress = "progress" in summaries ? summaries.progress : undefined;
      return {
        status: progress ? "partial" : "ok",
        source: { sessionId: entry.sessionId, databaseIdentity },
        ...watermark,
        appendSafe: summaries.appendSafe,
        branches: summaries.branches,
        ...progress,
      };
    },
    { operationLabel: "session branch summaries read" },
  );
}

export function readSessionBranchSummariesInWorker(
  request: SessionBranchSummaryReadRequest,
): SessionBranchSummaryWorkerResult {
  const result = withScopedOpenClawAgentDatabaseReadOnly(
    (database) => readSessionBranchSnapshot(database, request),
    request.database,
  );
  return result.found ? result.value : { status: "missing-session" };
}
