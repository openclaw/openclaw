import { createLazyDecisionProvider } from "openclaw/plugin-sdk/provider-entry";

export function buildParallelDecisionProvider() {
  return createLazyDecisionProvider({
    id: "parallel",
    loadRuntime: () => import("./decision-provider.runtime.js"),
    pickEvaluate: (runtime) => runtime.evaluateParallelDecision,
  });
}
