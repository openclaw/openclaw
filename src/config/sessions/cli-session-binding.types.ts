export type CliSessionReseedReceipt = {
  version: 1;
  promptHash: string;
  localSessionId: string;
  userTurnDisposition: "persisted" | "omitted";
  /** Native assistant row produced only to initialize a fork for manual compaction. */
  omittedAssistantId?: string;
  /** Native compact summary of the recovery turn; later summaries are ordinary history. */
  omittedSummaryId?: string;
};

export type CliSessionBinding = {
  sessionId: string;
  /** Last transcript checkpoint accepted by the backend's resume contract. */
  resumeCheckpointId?: string;
  /** Fork this source on resume until a distinct successor is saved. */
  forkNextResume?: true;
  /** Trust an explicitly attached CLI session even when auth, prompt, or MCP fingerprints drift. */
  forceReuse?: boolean;
  authProfileId?: string;
  authEpoch?: string;
  authEpochVersion?: number;
  extraSystemPromptHash?: string;
  messageToolPolicyHash?: string;
  promptToolNamesHash?: string;
  cwdHash?: string;
  mcpConfigHash?: string;
  mcpResumeHash?: string;
  /** Identifies one synthetic history prompt and the trusted local handling of its user turn. */
  reseedReceipt?: CliSessionReseedReceipt;
  /** Exact maintenance rows in a forked native transcript, not the parent's local reseed receipt. */
  forkedCompactionSeed?: {
    promptHash: string;
    omittedAssistantId: string;
    omittedSummaryId?: string;
  };
  /** Last input snapshot supplied to this native session, independent of recovery authority. */
  transcriptCursor?: {
    localSessionId: string;
    entryId: string | null;
    runId: string;
    userEntryId?: string;
  };
};
