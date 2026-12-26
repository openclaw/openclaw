import type { EngineConnection } from "../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { WorkerOperationHandlers } from "../state/worker-operation-registry.js";
import { queryTranscriptReadEntries, readTranscriptLibraryEntry } from "./store-read.js";
import type { TranscriptReadOperations, TranscriptReadRequests } from "./store-worker-contract.js";

type ReadKey = keyof TranscriptReadRequests;

function readIfAvailable<Key extends ReadKey>(
  db: EngineConnection,
  read: () => TranscriptReadRequests[Key]["output"],
): TranscriptReadOperations[Key]["output"] | undefined {
  return hasMeetingTranscriptTables(db) ? { ok: true, value: read() } : undefined;
}

const MEETING_TRANSCRIPT_TABLES = [
  "meeting_transcript_sessions",
  "meeting_transcript_utterances",
  "meeting_transcript_summaries",
] as const;

function hasMeetingTranscriptTables(db: EngineConnection) {
  return MEETING_TRANSCRIPT_TABLES.every((table) => tableExists(db, table));
}

export const meetingTranscriptLibraryReadOperations = {
  "meetingTranscripts.readEntries": (
    params: TranscriptReadRequests["transcripts.readEntries"]["input"],
    db,
  ) => ({
    type: "meetingTranscripts.readEntries" as const,
    result: readIfAvailable<"transcripts.readEntries">(db, () =>
      queryTranscriptReadEntries(db, params),
    ),
  }),
  "meetingTranscripts.libraryEntry": (
    params: TranscriptReadRequests["transcripts.libraryEntry"]["input"],
    db,
  ) => ({
    type: "meetingTranscripts.libraryEntry" as const,
    result: readIfAvailable<"transcripts.libraryEntry">(db, () =>
      runSqliteReadSnapshotSync(db, () => readTranscriptLibraryEntry(db, params)),
    ),
  }),
} satisfies WorkerOperationHandlers<EngineConnection>;
