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
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  details?: T;
}

export interface CompactionSettings {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
  enabled: true,
  reserveTokens: 16384,
  keepRecentTokens: 20000,
};

export interface ContextUsageEstimate {
  tokens: number;
  usageTokens: number;
  trailingTokens: number;
  lastUsageIndex: number | null;
}

export interface CompactionPreparation {
  details?: Pick<CompactionDetails, "consumedBeforeEntryId">;
  summaryTokenBudget?: number;
  firstKeptEntryId: string;
  messagesToSummarize: AgentMessage[];
  turnPrefixMessages: AgentMessage[];
  isSplitTurn: boolean;
  requestSelection?: { state: "unresolved"; request: string } | { state: "none" };
  latestUnresolvedUserRequest?: string;
  tokensBefore: number;
  previousSummary?: string;
  previousSummaryDetails?: CompactionDetails;
  fileOps: FileOperations;
  settings: CompactionSettings;
}

export function prepareCompaction(
  pathEntries: SessionTreeEntry[],
  settings: CompactionSettings,
  requestState?: "unresolved",
  constraints?: CompactionRetentionConstraints,
): Result<CompactionPreparation | undefined, CompactionError> {
  return prepareCompactionEntries(pathEntries, settings, requestState, constraints);
}

export { serializeConversation } from "./utils.js";
