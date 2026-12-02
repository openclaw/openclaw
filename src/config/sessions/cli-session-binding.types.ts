export type CliSessionReseedReceipt = {
  version: 1;
  promptHash: string;
  localSessionId: string;
  userTurnDisposition: "persisted" | "omitted";
};

export type CliSessionBinding = {
  sessionId: string;
  /** Last checkpoint accepted for resume. */
  resumeCheckpointId?: string;
  // Pairs the native summary UUID with its position in the copied transcript.
  compactionAnchor?: { checkpointId: string; entryId: string };
  /** Fork on resume until a new native ID is saved. */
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
  /** Last native input snapshot. Recovery is authorized separately. */
  transcriptCursor?: {
    localSessionId: string;
    entryId: string | null;
    runId: string;
    userEntryId?: string;
  };
};
