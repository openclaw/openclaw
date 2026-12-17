import { createLazyDecisionProvider } from "openclaw/plugin-sdk/provider-entry";

export function buildClawRouterDecisionProvider() {
  return createLazyDecisionProvider({
    id: "clawrouter",
    loadRuntime: () => import("./decision-provider.runtime.js"),
    pickEvaluate: (runtime) => runtime.evaluateClawRouterDecision,
  });
}
