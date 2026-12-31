import type { Result } from "@openclaw/normalization-core/result";
import type { AssistantMessage } from "../../llm/types.js";
import type {
  TranscriptAppendRefusal,
  TranscriptMessageAppendResult,
} from "./session-accessor.sqlite-contract.js";
import type { PreparedTranscriptMessageAppend } from "./session-accessor.sqlite-transcript-message-append.types.js";
import type { InternalSessionEntry } from "./types.js";

export type AbortedSessionTranscriptPartial = {
  runId: string;
  message: Record<string, unknown>;
  now?: number;
  expectedLifecycleRevision?: string | null;
  previousWriterRunId?: string;
};

export type AbortedSessionTranscriptPartialResult =
  | { skipped: true }
  | {
      skipped: false;
      append: TranscriptMessageAppendResult<Record<string, unknown>>;
      lifecycleRevision?: string;
      messageSeq?: number;
    };

export type CustomMessageReport = {
  customType: string;
  content: unknown;
  details?: unknown;
  display?: unknown;
  timestamp?: unknown;
};
export type CustomMessageReportAppend = {
  customType: string;
  content: string;
  display: boolean;
  excludeFromContext?: boolean;
  details?: unknown;
};
export type TranscriptReport =
  | { kind: "assistant"; message: AssistantMessage & { responseId: string } }
  | {
      kind: "custom";
      customTypes: readonly string[];
      customRunId?: string;
      selectReport: (
        latest: CustomMessageReport | undefined,
      ) => CustomMessageReportAppend | undefined;
    };

export type SelectedTranscriptReport =
  | Extract<TranscriptReport, { kind: "assistant" }>
  | { kind: "custom"; eventJson: string };

export type TranscriptReportSelection =
  | { kind: "assistant"; responseId: string }
  | Pick<Extract<TranscriptReport, { kind: "custom" }>, "kind" | "customTypes" | "customRunId">;

export type PreparedTranscriptReport = {
  appendParentId: string | null;
  suppressed: boolean;
  latest: CustomMessageReport | undefined;
};

export type TranscriptReportCommit = {
  committed: boolean;
  projectionNeedsReconcile: boolean;
  assistantUpdate?: { messageId: string; messageSeq?: number; lifecycleRevision?: string };
  abortedPartial?: AbortedSessionTranscriptPartialResult;
  sessionEntryChanged?: boolean;
  entry?: InternalSessionEntry;
  fullEntry?: InternalSessionEntry;
};

export type TranscriptReportWorkerOperations = {
  abortedPartial: {
    input: AbortedSessionTranscriptPartial & {
      preparedMessage: PreparedTranscriptMessageAppend<Record<string, unknown>>;
    };
    output: Result<TranscriptReportCommit, TranscriptAppendRefusal>;
  };
  prepare: {
    input: TranscriptReportSelection;
    output: Result<PreparedTranscriptReport | "cold", TranscriptAppendRefusal>;
  };
  append: {
    input: Extract<SelectedTranscriptReport, { kind: "custom" }> & {
      advanceUnreadActivity?: true;
    };
    output: Result<TranscriptReportCommit, TranscriptAppendRefusal>;
  };
  repairUnreadActivity: {
    input: { noticeAt: number };
    output: Result<TranscriptReportCommit, TranscriptAppendRefusal>;
  };
  assistant: {
    input: Extract<TranscriptReport, { kind: "assistant" }> & {
      preparedMessage: PreparedTranscriptMessageAppend<
        Extract<TranscriptReport, { kind: "assistant" }>["message"]
      >;
    };
    output: Result<TranscriptReportCommit, TranscriptAppendRefusal>;
  };
};
