export type CliSessionReseedReceipt = {
  version: 1;
  promptHash: string;
  localSessionId: string;
  userTurnDisposition: "persisted" | "omitted";
};

export type CliSessionBinding = {
  sessionId: string;
  /** Last transcript checkpoint accepted by the backend's resume contract. */
  resumeCheckpointId?: string;
  /** Copied transcript position for a native summary that has no local assistant row. */
  compactionAnchor?: { checkpointId: string; entryId: string };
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
  /** Last input snapshot supplied to this native session, independent of recovery authority. */
  transcriptCursor?: {
    localSessionId: string;
    entryId: string | null;
    runId: string;
    userEntryId?: string;
  };
};
