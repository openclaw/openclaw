import { createLazyDecisionProvider } from "openclaw/plugin-sdk/provider-entry";

export function buildOpenAIDecisionProvider() {
  return createLazyDecisionProvider({
    id: "openai",
    loadRuntime: () => import("./decision-provider.runtime.js"),
    pickEvaluate: (runtime) => runtime.evaluateOpenAIDecision,
  });
}
