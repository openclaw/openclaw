import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { estimateRetainedDataSize } from "../../infra/retained-data-size.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly-open.js";
import { withScopedOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly-scope.js";
import { readSessionBranchSummaries } from "./session-accessor.sqlite-branch-summaries.js";
import {
  SESSION_BRANCH_CACHE_MAX_BYTES,
  type SessionBranchSummaryReadRequest,
  type SessionBranchSummaryWorkerResult,
} from "./session-accessor.sqlite-branches.js";
import { readSessionEntryIdentity } from "./session-accessor.sqlite-entry-read.js";
import { readSessionTranscriptHotWatermark } from "./session-accessor.sqlite-transcript-watermark-read.js";
import type { SessionBranchSummary } from "./session-accessor.types.js";

function packLargeBranches(branches: readonly SessionBranchSummary[]): Uint8Array | undefined {
  const size = estimateRetainedDataSize([branches]);
  return size.truncated || size.approximateBytes > SESSION_BRANCH_CACHE_MAX_BYTES
    ? new Uint8Array(zstdCompressSync(JSON.stringify(branches)))
    : undefined;
}

function unpackBranches(packed: Uint8Array): SessionBranchSummary[] {
  return JSON.parse(zstdDecompressSync(packed).toString("utf8"));
}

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
      const current =
        previous?.source?.sessionId === entry.sessionId &&
        previous.source.databaseIdentity === databaseIdentity &&
        previous.generation === watermark.generation &&
        previous.maxSeq !== null &&
        watermark.maxSeq !== null &&
        (previous.scan ? previous.maxSeq < watermark.maxSeq : previous.maxSeq <= watermark.maxSeq)
          ? previous
          : undefined;
      const cached = current?.packedBranches
        ? { ...current, branches: unpackBranches(current.packedBranches) }
        : current;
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
      const packedBranches =
        !request.paged || summaries === cached ? undefined : packLargeBranches(summaries.branches);
      return {
        status: progress ? "partial" : "ok",
        source: { sessionId: entry.sessionId, databaseIdentity },
        ...watermark,
        appendSafe: summaries.appendSafe,
        branches: progress && packedBranches ? [] : summaries.branches,
        ...(packedBranches ? { packedBranches } : {}),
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
