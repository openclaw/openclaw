import type { CliSessionBinding, CliSessionReseedReceipt } from "./types.js";

export type InternalCliSessionReseedReceipt = CliSessionReseedReceipt & {
  /** Native assistant row produced only to initialize a fork for manual compaction. */
  omittedAssistantId?: string;
  /** Native compact summary of the recovery turn; later summaries are ordinary history. */
  omittedSummaryId?: string;
};

/** Durable CLI recovery metadata is not part of the plugin session contract. */
export type InternalCliSessionBinding = CliSessionBinding & {
  reseedReceipt?: InternalCliSessionReseedReceipt;
  /** Exact maintenance rows in a forked native transcript, not the parent's local reseed receipt. */
  forkedCompactionSeed?: {
    promptHash: string;
    omittedAssistantId: string;
    omittedSummaryId?: string;
  };
};
