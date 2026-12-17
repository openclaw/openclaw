import type { ModelDecisionCapabilities } from "@openclaw/model-catalog-core/model-catalog-types";

export type PreparedDecisionBillingFacts = {
  provider: string;
  model: string;
  billing?: ModelDecisionCapabilities["billing"];
};
