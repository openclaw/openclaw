import { createLazyDecisionProvider } from "openclaw/plugin-sdk/provider-entry";
import { RERANK_PROVIDER_ID } from "./decision-metadata.js";

export function buildRerankDecisionProvider() {
  return createLazyDecisionProvider({
    id: RERANK_PROVIDER_ID,
    loadRuntime: () => import("./decision-provider.runtime.js"),
    pickEvaluate: (runtime) => runtime.evaluateRerankDecision,
  });
}
