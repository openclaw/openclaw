import type { Result } from "@openclaw/normalization-core/result";
import type {
  WorkerTranscriptCommitInput,
  WorkerTranscriptCommitOutcome,
} from "../../gateway/worker-environments/transcript-commit-store.worker-contract.js";
import type {
  ApplyTranscriptCommitResult,
  CommittedAgentMessage,
  TranscriptCommitInput,
  WorkerTranscriptCustody,
} from "../../gateway/worker-environments/transcript-commit.types.js";
import type {
  SessionTranscriptContextVersion,
  SessionTranscriptWriteScope,
  TranscriptAppendRefusal,
} from "./session-accessor.sqlite-contract.js";
import type {
  PreparedTranscriptReport,
  TranscriptReportWorkerOperations,
} from "./session-accessor.sqlite-transcript-reports.types.js";
import type {
  SessionTranscriptManualTrimResult,
  SessionTranscriptWriteLockAccessorContext,
} from "./session-accessor.types.js";
import type { SessionPendingInputWorkerReceipt } from "./session-pending-input.types.js";
import type { SessionSourcePredicate } from "./session-source-authority.js";
import type {
  SessionMessageRewriteSelection,
  SessionMessageRewriteSnapshot,
  SessionMessageRewriteCommitted,
  SessionTranscriptCorrectionCommitted,
  SessionTranscriptCorrectionInput,
} from "./session-transcript-mutation.types.js";

export type SessionActorMemoryWorkerTranscriptLedger = {
  environmentId: string;
  nextSeq: number;
  receipts: Map<number, { requestHash: string; outcome: WorkerTranscriptCommitOutcome }>;
};

type Target = { scope: SessionTranscriptWriteScope & { sessionId: string } };
export type SessionActorMemoryReportsReads = {
  "session.transcript.messageFacts": {
    input: Target & Parameters<SessionTranscriptWriteLockAccessorContext["readMessageFacts"]>[0];
    output: {
      version: SessionTranscriptContextVersion;
      facts: Awaited<ReturnType<SessionTranscriptWriteLockAccessorContext["readMessageFacts"]>>;
    };
  };
  "session.rewrite.prepare": {
    input: Target & Pick<SessionMessageRewriteSelection, "target" | "expectedEntry">;
    output: SessionMessageRewriteSnapshot | null;
  };
  "session.report.prepare": {
    input: Target & { selection: TranscriptReportWorkerOperations["prepare"]["input"] };
    output: Result<
      { facts: PreparedTranscriptReport; version: SessionTranscriptContextVersion },
      TranscriptAppendRefusal
    >;
  };
  "session.correction.prepare": {
    input: Target & { afterSeq?: number; messageIdempotencyKey?: string };
    output: {
      rows: Array<{ seq: number; eventJson: string }>;
      version: SessionTranscriptContextVersion;
    };
  };
};
export type SessionActorMemoryReportsWrites = {
  [Key in "assistant" | "abortedPartial" as `session.report.${Key}`]: {
    input: Target & { report: TranscriptReportWorkerOperations[Key]["input"] };
    output: TranscriptReportWorkerOperations[Key]["output"];
  };
} & {
  "session.event.append": {
    input: Target & { eventJson: string };
    output: boolean;
  };
  "session.report.append": {
    input: Target & {
      version: SessionTranscriptContextVersion;
      report: TranscriptReportWorkerOperations["append"]["input"];
    };
    output: TranscriptReportWorkerOperations["append"]["output"];
  };
  "session.report.repairUnreadActivity": {
    input: Target & TranscriptReportWorkerOperations["repairUnreadActivity"]["input"];
    output: TranscriptReportWorkerOperations["repairUnreadActivity"]["output"];
  };
  "session.rewrite.commit": {
    input: SessionActorMemoryReportsReads["session.rewrite.prepare"]["input"] & {
      expected: SessionMessageRewriteSnapshot;
      message: unknown;
      returnUnchanged?: boolean;
    };
    output: SessionMessageRewriteCommitted;
  };
  "session.transcript.manualCompact": {
    input: Target & { maxLines: number; nowMs?: number; sources?: SessionSourcePredicate[] };
    output: SessionTranscriptManualTrimResult;
  };
  "session.correction.commit": {
    input: Target & Omit<SessionTranscriptCorrectionInput, "scope" | "fence">;
    output: SessionTranscriptCorrectionCommitted;
  };
  "session.workerTranscript.commit": {
    input: Target & {
      receipt: WorkerTranscriptCommitInput;
      batch: Omit<TranscriptCommitInput, "scope">;
      preparedMessages: readonly CommittedAgentMessage[];
      /** Pending inputs these rows consume in the same mutation, by idempotency key. */
      custody?: readonly WorkerTranscriptCustody[];
    };
    output: {
      result: ApplyTranscriptCommitResult;
      outcome: WorkerTranscriptCommitOutcome;
      replayed: boolean;
      custody?: { idempotencyKey: string; receipt: SessionPendingInputWorkerReceipt }[];
    };
  };
};
type Operations = SessionActorMemoryReportsReads & SessionActorMemoryReportsWrites;
export type SessionActorMemoryReportsCommand = {
  [Key in keyof Operations]: { type: Key; input: Operations[Key]["input"] };
}[keyof Operations];
