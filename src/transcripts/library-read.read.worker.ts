import type { EngineConnection } from "../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { WorkerOperationHandlers } from "../state/worker-operation-registry.js";
import {
  queryTranscriptReadEntries,
  readTranscriptLibraryEntry,
  TranscriptLibraryError,
} from "./store-read.js";
import type { TranscriptReadOperations, TranscriptReadRequests } from "./store-worker-contract.js";

type ReadKey = keyof TranscriptReadRequests;

export function transcriptReadResult<Key extends ReadKey>(
  read: () => TranscriptReadRequests[Key]["output"],
): TranscriptReadOperations[Key]["output"] {
  try {
    return { ok: true, value: read() };
  } catch (error) {
    if (!(error instanceof TranscriptLibraryError)) {
      throw error;
    }
    return {
      ok: false,
      error: { type: error.type, message: error.message, maxBytes: error.maxBytes },
    };
  }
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
    result: hasMeetingTranscriptTables(db)
      ? transcriptReadResult<"transcripts.readEntries">(() =>
          queryTranscriptReadEntries(db, params),
        )
      : undefined,
  }),
  "meetingTranscripts.libraryEntry": (
    params: TranscriptReadRequests["transcripts.libraryEntry"]["input"],
    db,
  ) => ({
    type: "meetingTranscripts.libraryEntry" as const,
    result: hasMeetingTranscriptTables(db)
      ? transcriptReadResult<"transcripts.libraryEntry">(() =>
          runSqliteReadSnapshotSync(db, () => readTranscriptLibraryEntry(db, params)),
        )
      : undefined,
  }),
} satisfies WorkerOperationHandlers<EngineConnection>;
