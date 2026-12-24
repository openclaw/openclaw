import type { ProviderPlugin } from "../plugins/provider-plugin.types.js";
import type { DecisionExecutionLifetime } from "./execution-types.js";
import type { DecisionProviderContextV2 } from "./provider-context.js";
import type { ProviderDecisionOutcome, ProviderDecisionOutcomeV2 } from "./provider-outcomes.js";
import type { DecisionBatchV2 } from "./types-v2.js";
import type { DecisionBatch } from "./types.js";

export interface DecisionProviderV1 {
  readonly id: string;
  readonly contractVersion: 1;
  isReady?(): boolean;
  evaluate(
    batch: DecisionBatch,
    context: DecisionExecutionLifetime & {
      readonly model: string;
      readonly agentId?: string;
      readonly isAdmissible?: () => boolean;
    },
  ): Promise<ProviderDecisionOutcome>;
}

export interface DecisionProviderV2 {
  readonly id: string;
  readonly contractVersion: 2;
  readonly provider?: Omit<ProviderPlugin, "id">;
  evaluate(
    batch: DecisionBatchV2,
    context: DecisionProviderContextV2,
  ): Promise<ProviderDecisionOutcomeV2>;
}
