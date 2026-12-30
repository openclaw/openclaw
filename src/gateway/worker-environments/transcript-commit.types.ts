import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import type {
  SessionTranscriptRuntimeTarget,
  SessionTranscriptWriteScope,
} from "../../config/sessions/session-accessor.types.js";
import type { SessionPendingInputWorkerFacts } from "../../config/sessions/session-pending-input.types.js";
import type { TranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";

export type CommittedAgentMessage = Extract<
  AgentMessage,
  { role: "assistant" | "toolResult" | "user" | "custom" }
> & { idempotencyKey: string };

export type AppliedTranscriptMessage = {
  appended: boolean;
  message: AgentMessage;
  messageId: string;
  messageSeq?: number;
  anchor?: TranscriptEntryAnchor;
  recordTimestamp?: string;
};

export type ApplyTranscriptCommitResult =
  | { ok: true; messages: AppliedTranscriptMessage[]; lifecycleRevision: string | undefined }
  | { ok: false; reason: "invalid-batch" | "session-not-attached" | "stale-base-leaf" };

export type TranscriptCommitInput = {
  scope: Omit<SessionTranscriptWriteScope, "env"> & SessionTranscriptRuntimeTarget;
  lifecycleRevision: string | undefined;
  requestedBaseLeafId: string | null;
  recoverPersistedBatch: boolean;
  runId?: string | null;
  messages: readonly CommittedAgentMessage[];
  cwd: string;
};

export type WorkerTranscriptCustody = {
  idempotencyKey: string;
  facts: SessionPendingInputWorkerFacts;
  relocation?: string;
};
