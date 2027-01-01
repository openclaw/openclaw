import { finalizePluginModelUsage } from "../plugins/runtime/runtime-model-usage.js";
import type { DecisionOutcome, DecisionOutcomeV2 } from "./host-outcomes.js";

type Outcome = DecisionOutcome | DecisionOutcomeV2;
export type DecisionEvaluation<T extends Outcome = Outcome> = {
  outcome: T;
  usageFacts?: Pick<
    Parameters<typeof finalizePluginModelUsage>[0],
    "cfg" | "hostPluginId" | "target" | "preparedBilling" | "rawUsage"
  >;
};

export function completeDecisionEvaluation<T extends Outcome>(
  evaluation: DecisionEvaluation<T>,
): T {
  if (evaluation.usageFacts?.rawUsage !== undefined) {
    finalizePluginModelUsage({
      ...evaluation.usageFacts,
      estimate: "none",
    });
  }
  return evaluation.outcome;
}
