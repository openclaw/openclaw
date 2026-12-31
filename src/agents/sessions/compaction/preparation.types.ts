import type { TransportOutputClamp, TransportStream } from "@openclaw/ai/transports";
import type { CompactionSettings } from "../../../../packages/agent-core/src/harness/compaction/compaction.js";

export type CompactionRequestBudget = Readonly<{
  contextWindow: number;
  /** Limit the retained history, not the checkpoint request, when the model window is known. */
  replacementOnly?: true;
  replyTokens?: number;
  reserveTokens: number;
  fixedTokens: number;
  pendingTokens: number;
  pendingQueuedContextTokens?: number;
  pendingUserTokens?: number;
  pendingUserIdempotencyKey?: string;
}>;

export type CompactionTransportBudget = Pick<
  CompactionRequestBudget,
  "contextWindow" | "replyTokens"
> &
  Readonly<{
    outputClamp?: TransportOutputClamp;
    additionalInputTokens?: number;
    summaryOutputMutable?: boolean;
    resolveOutputTokens?: TransportStream["resolveOutputTokens"];
  }>;

export type CompactionRequestConstraints = Readonly<{
  requestBudget?: CompactionRequestBudget;
  requestFromEntryId?: string;
  pendingUserEntryId?: string;
  minimumTail?: true;
  historyGuard?: {
    maxBytes: number;
    maxEvents: number;
    checkpointBytes: number;
    /** Sizes from measureStoredEntryBytes, when the caller prepares the same entries twice. */
    entryBytes?: ReadonlyMap<string, number>;
  };
}>;

export type AgentCompactionPreparationOptions = CompactionRequestConstraints & {
  freshStart?: true;
  itemId: string;
  settings: CompactionSettings;
  mode: "manual" | "auto";
  requestState?: "unresolved";
};
