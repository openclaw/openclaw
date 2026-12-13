import type { CompactionSettings } from "../../../../packages/agent-core/src/harness/compaction/compaction.js";

export type CompactionRequestBudget = Readonly<{
  contextWindow: number;
  reserveTokens: number;
  fixedTokens: number;
  pendingTokens: number;
  pendingQueuedContextTokens?: number;
  pendingUserTokens?: number;
  pendingUserIdempotencyKey?: string;
}>;

export type CompactionRequestConstraints = Readonly<{
  requestBudget?: CompactionRequestBudget;
  requestFromEntryId?: string;
  pendingUserEntryId?: string;
  minimumTail?: true;
}>;

export type AgentCompactionPreparationOptions = CompactionRequestConstraints & {
  itemId: string;
  settings: CompactionSettings;
  mode: "manual" | "auto";
  requestState?: "unresolved";
};
