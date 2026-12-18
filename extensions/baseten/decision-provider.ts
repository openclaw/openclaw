import { createLazyDecisionProvider } from "openclaw/plugin-sdk/provider-entry";

export function buildBasetenDecisionProvider() {
  return createLazyDecisionProvider({
    id: "baseten",
    loadRuntime: () => import("./decision-provider.runtime.js"),
    pickEvaluate: (runtime) => runtime.evaluateBasetenDecision,
  });
}
