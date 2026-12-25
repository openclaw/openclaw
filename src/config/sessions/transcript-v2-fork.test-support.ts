import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import type { ResolvedTranscriptScope } from "./session-accessor.sqlite-scope-helpers.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { copySessionForkProjection } from "./session-fork-projection-copy.js";
import { shareTranscriptRuns } from "./transcript-v2-ranges.js";
import { logicalTranscriptRowsSql } from "./transcript-v2-reads.js";

export function appendSharedFork(
  database: OpenClawAgentDatabase,
  parentId: string,
  child: ResolvedTranscriptScope,
  header: TranscriptEvent,
  lastSeq: number,
): void {
  runSqliteImmediateTransactionSync(database.db, () => {
    const head = database.db
      .prepare(
        `SELECT max(seq) AS seq FROM ${logicalTranscriptRowsSql("transcript_events")} AS logical_rows WHERE session_id = ?`,
      )
      .get(parentId)?.seq;
    if (typeof head !== "number") {
      throw new Error("Shared fork fixture requires parent history");
    }
    appendTranscriptEventsInTransaction(database, child, [header], { transcriptStorage: "v2" });
    shareTranscriptRuns(database.db, parentId, child.sessionId, [{ first: 1, end: lastSeq + 1 }]);
    copySessionForkProjection(
      database,
      parentId,
      child.sessionId,
      head,
      lastSeq,
      String(
        database.db
          .prepare(
            `SELECT event_id FROM ${logicalTranscriptRowsSql("transcript_event_identities")} AS logical_rows WHERE session_id = ? AND seq = ?`,
          )
          .get(parentId, lastSeq)?.event_id,
      ),
    );
  });
}
