import type { AgentMessage } from "../../types.js";
import type { CompactionError, Result, SessionTreeEntry } from "../types.js";
import type { CompactionRetentionConstraints } from "./compaction-cut-point.js";
import type { CompactionDetails } from "./compaction-details.js";
import { prepareCompactionEntries } from "./compaction-preparation.js";
import type { FileOperations } from "./utils.js";

export {
  calculateContextTokens,
  getLastAssistantUsage,
  estimateContextTokens,
} from "./compaction-preparation.js";

export {
  estimateTokens,
  findCutPoint,
  findTurnStartIndex,
  IMAGE_BLOCK_TOKENS,
} from "./compaction-cut-point.js";

export type { CompactionDetails } from "./compaction-details.js";

export interface CompactionResult<T = unknown> {
  /** Summary text that replaces compacted history in future context. */
  summary: string;
  /** Entry id where retained history starts. */
  firstKeptEntryId: string;
  tokensBefore: number;
  /** Optional implementation-specific details stored with the compaction entry. */
  details?: T;
}

export interface CompactionSettings {
  /** Enable automatic compaction decisions. */
  enabled: boolean;
  /** Tokens reserved for summary prompt and output. */
  reserveTokens: number;
  /** Approximate recent-context tokens to keep after compaction. */
  keepRecentTokens: number;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
  enabled: true,
  reserveTokens: 16384,
  keepRecentTokens: 20000,
};

export interface ContextUsageEstimate {
  /** Estimated total context tokens. */
  tokens: number;
  /** Tokens reported by the most recent assistant usage block. */
  usageTokens: number;
  /** Estimated tokens not covered by usable provider usage. */
  trailingTokens: number;
  /** Index of the message that provided usage, or null when none exists. */
  lastUsageIndex: number | null;
}

export interface CompactionPreparation {
  /** Remaining foreground summary tokens, independent of the summarizer's context window. */
  summaryTokenBudget?: number;
  /** Entry id where retained history starts. */
  firstKeptEntryId: string;
  /** Messages summarized into the history summary. */
  messagesToSummarize: AgentMessage[];
  /** Prefix messages summarized separately when compaction splits a turn. */
  turnPrefixMessages: AgentMessage[];
  isSplitTurn: boolean;
  /** Run-owner selection; absent for legacy callers that infer from transcript history. */
  requestSelection?: { state: "unresolved"; request: string } | { state: "none" };
  /** Bounded unresolved request projected for existing extension consumers. */
  latestUnresolvedUserRequest?: string;
  tokensBefore: number;
  /** Previous compaction summary used for iterative updates. */
  previousSummary?: string;
  /** File metadata already appended to the previous compaction summary. */
  previousSummaryDetails?: CompactionDetails;
  /** File operations extracted from summarized history. */
  fileOps: FileOperations;
  settings: CompactionSettings;
}

/** Public SDK preparation keeps source-observation details inside the internal owner. */
export function prepareCompaction(
  pathEntries: SessionTreeEntry[],
  settings: CompactionSettings,
  requestState?: "unresolved",
  constraints?: CompactionRetentionConstraints,
): Result<CompactionPreparation | undefined, CompactionError> {
  return prepareCompactionEntries(pathEntries, settings, requestState, constraints);
}

export { serializeConversation } from "./utils.js";
