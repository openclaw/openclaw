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
import type { SessionBranchSummarySnapshot } from "./session-history-read.types.js";

export function readSessionBranchSnapshot(
  database: OpenClawAgentReadOnlyDatabase,
  request: Omit<SessionBranchSummaryReadRequest, "database">,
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
      const source = { sessionId: entry.sessionId, databaseIdentity };
      const currentPrefix = <T extends Omit<SessionBranchSummarySnapshot, "branches">>(
        prefix: T | undefined,
      ) =>
        prefix?.source?.sessionId === source.sessionId &&
        prefix.source.databaseIdentity === databaseIdentity &&
        prefix.generation === watermark.generation &&
        prefix.maxSeq !== null &&
        watermark.maxSeq !== null &&
        prefix.maxSeq <= watermark.maxSeq
          ? prefix
          : undefined;
      const cached = currentPrefix(request.previous);
      const summaries =
        cached?.maxSeq === watermark.maxSeq
          ? cached
          : readSessionBranchSummaries(database, entry.sessionId, cached, {
              position: currentPrefix(request.scan),
              maxRows: request.maxRows,
              stop: request.stop,
              lastSeq: watermark.maxSeq,
            });
      if ("resumed" in summaries) {
        const { maxSeq, ...progress } = summaries;
        return {
          status: "partial",
          position: { source, generation: watermark.generation, maxSeq },
          ...progress,
        };
      }
      return {
        status: "ok",
        source,
        ...watermark,
        appendSafe: summaries.appendSafe,
        branches: summaries.branches,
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
