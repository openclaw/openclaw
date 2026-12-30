import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { sqliteExtendedResultCode } from "../infra/sqlite-error-diagnostics.js";
import { requestSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { assertOpenClawStateLeaseWorkerOwnedInTransaction } from "../state/openclaw-state-lease-worker.js";
import type { OpenClawStateLeaseIdentity } from "../state/openclaw-state-lease.types.js";
import type {
  WorkerOperationContext,
  WorkerOperationHandlers,
} from "../state/worker-operation-registry.js";
import { ensureMeetingTranscriptsSchema } from "./sqlite-schema.js";
import { transcriptSessionExportKey } from "./store-artifacts.js";
import { TranscriptSessionConflictError, TranscriptsSummaryChangedError } from "./store-errors.js";
import {
  deleteEmptyMeetingTranscriptCandidateInDatabase,
  markMeetingTranscriptPendingExportsInDatabase,
  updateMeetingTranscriptExportManifestInDatabase,
  writeMeetingTranscriptSessionInDatabase,
  writeMeetingTranscriptSummaryInDatabase,
} from "./store-sqlite-write.js";
import { appendMeetingTranscriptUtterance } from "./store-sqlite.js";
import type { TranscriptSessionDescriptor } from "./types.js";

type SessionIdentity = Pick<TranscriptSessionDescriptor, "sessionId" | "startedAt">;
type ExportInput = {
  session: SessionIdentity;
  lease?: OpenClawStateLeaseIdentity;
  readOnly?: boolean;
};

const SQLITE_BUSY = 5;
const APPEND_RETRY_BUSY_TIMEOUT_MS = 250;

function writeTranscript<T>(
  input: { readOnly?: boolean },
  { open, stateOptions }: WorkerOperationContext,
  operationLabel: string,
  write: (db: EngineConnection) => T,
  {
    exportInput,
    busyTimeoutMs,
    onBusyBeforeWrite,
  }: {
    exportInput?: ExportInput;
    busyTimeoutMs?: number;
    onBusyBeforeWrite?: () => T;
  } = {},
) {
  const options = { database: open(), ...stateOptions(), readOnly: input.readOnly };
  ensureMeetingTranscriptsSchema(options);
  let entered = false;
  try {
    return runOpenClawStateWriteTransaction(
      ({ db }) => {
        entered = true;
        const assertWrite = (stage: "transaction" | "commit") => {
          if (exportInput?.lease) {
            const { lease, session } = exportInput;
            if (
              lease.scope !== "meeting-transcript.export" ||
              lease.key !== transcriptSessionExportKey(session)
            ) {
              throw new Error("Transcript export lease does not match its session");
            }
            assertOpenClawStateLeaseWorkerOwnedInTransaction(db, lease);
          } else {
            requestSqliteWorkerOperationAdmission({ stage, facts: undefined });
          }
        };
        assertWrite("transaction");
        const result = write(db);
        assertWrite("commit");
        return result;
      },
      options,
      { operationLabel, busyTimeoutMs },
    );
  } catch (error) {
    // An utterance need not carry an ID. Never replay a write or a failed commit.
    const db = options.database.db;
    if (
      onBusyBeforeWrite &&
      !entered &&
      sqliteExtendedResultCode(error) === SQLITE_BUSY &&
      !isPostgresSqlConnection(db) &&
      db.isOpen &&
      !db.isTransaction
    ) {
      return onBusyBeforeWrite();
    }
    throw error;
  }
}

export const transcriptWriteOperations = {
  "transcripts.append": (
    input: Omit<Parameters<typeof appendMeetingTranscriptUtterance>[0], "database"> & {
      readOnly?: boolean;
      retry?: true;
    },
    context,
  ) =>
    writeTranscript<"busy" | void>(
      input,
      context,
      "meeting-transcripts.utterance.append",
      (db) => appendMeetingTranscriptUtterance({ ...input, database: db }),
      input.retry
        ? {
            busyTimeoutMs: resolveTimeoutMs(
              "transcripts.append-retry-busy",
              APPEND_RETRY_BUSY_TIMEOUT_MS,
            ),
          }
        : { onBusyBeforeWrite: () => "busy" },
    ),
  "transcripts.writeSummary": (
    input: {
      session: SessionIdentity;
      summaryValues: Parameters<typeof writeMeetingTranscriptSummaryInDatabase>[2];
      guard?: Parameters<typeof writeMeetingTranscriptSummaryInDatabase>[3];
      readOnly?: boolean;
    },
    context,
  ) => {
    try {
      writeTranscript(input, context, "meeting-transcripts.summary.write", (db) =>
        writeMeetingTranscriptSummaryInDatabase(
          db,
          input.session,
          input.summaryValues,
          input.guard,
        ),
      );
      return { ok: true } as const;
    } catch (error) {
      if (error instanceof TranscriptsSummaryChangedError) {
        return { ok: false, reason: "changed" } as const;
      }
      throw error;
    }
  },
  "transcripts.writeSession": (
    input: Parameters<typeof writeMeetingTranscriptSessionInDatabase>[1] & { readOnly?: boolean },
    context,
  ) => {
    try {
      const receipt = writeTranscript(input, context, "meeting-transcripts.session.write", (db) =>
        writeMeetingTranscriptSessionInDatabase(db, input),
      );
      return { ok: true, ...receipt } as const;
    } catch (error) {
      if (error instanceof TranscriptsSummaryChangedError) {
        return { ok: false, reason: "changed" } as const;
      }
      if (error instanceof TranscriptSessionConflictError) {
        return { ok: false, reason: "conflict" } as const;
      }
      throw error;
    }
  },
  "transcripts.deleteEmptySessionCandidate": (
    input: { session: SessionIdentity; expectedInputRevision: string; readOnly?: boolean },
    context,
  ) =>
    writeTranscript(input, context, "meeting-transcripts.session.discard-empty", (db) =>
      deleteEmptyMeetingTranscriptCandidateInDatabase(
        db,
        input.session,
        input.expectedInputRevision,
      ),
    ),
  "transcripts.markPendingExports": (input: ExportInput & { fileNames: string[] }, context) =>
    writeTranscript(
      input,
      context,
      "meeting-transcripts.export.pending",
      (db) => markMeetingTranscriptPendingExportsInDatabase(db, input.session, input.fileNames),
      { exportInput: input },
    ),
  "transcripts.recordExportManifest": (
    input: ExportInput & { exportedHashes: Record<string, string>; removedExports: string[] },
    context,
  ) =>
    writeTranscript(
      input,
      context,
      "meeting-transcripts.export.record",
      (db) =>
        updateMeetingTranscriptExportManifestInDatabase(
          db,
          input.session,
          input.exportedHashes,
          new Set(input.removedExports),
        ),
      { exportInput: input },
    ),
} satisfies WorkerOperationHandlers;
