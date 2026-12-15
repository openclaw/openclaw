import type { DecisionBatchResultV2 } from "./types-v2.js";
import type { DecisionBatchResult } from "./types.js";

export type ProviderFailureReason =
  | "credentials-unavailable"
  | "authentication"
  | "rate-limited"
  | "transport"
  | "unsupported-input"
  | "invalid-response";

export type ProviderDecisionOutcome =
  | { readonly status: "ok"; readonly result: DecisionBatchResult }
  | {
      readonly status: "unavailable";
      readonly reason: ProviderFailureReason;
      readonly retryAfterMs?: number;
    };

export type ProviderDecisionOutcomeV2 =
  | { readonly status: "ok"; readonly result: DecisionBatchResultV2 }
  | Extract<ProviderDecisionOutcome, { status: "unavailable" }>;
