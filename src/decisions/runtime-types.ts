import type { DecisionEvaluateOptions, DecisionEvaluateOptionsV2 } from "./execution-types.js";
import type { DecisionOutcome, DecisionOutcomeV2 } from "./host-outcomes.js";
import type { DecisionBatchV2 } from "./types-v2.js";
import type { DecisionBatch } from "./types.js";

export interface DecisionRuntimeV1 {
  evaluate(batch: DecisionBatch, options: DecisionEvaluateOptions): Promise<DecisionOutcome>;
}

export interface DecisionRuntimeV2 extends DecisionRuntimeV1 {
  evaluateV2(
    batch: DecisionBatchV2,
    options: DecisionEvaluateOptionsV2,
  ): Promise<DecisionOutcomeV2>;
}
