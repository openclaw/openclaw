import { createLazyDecisionProvider } from "openclaw/plugin-sdk/provider-entry";

export function buildGoogleDecisionProvider() {
  return createLazyDecisionProvider({
    id: "google",
    loadRuntime: () => import("./decision-provider.runtime.js"),
    pickEvaluate: (runtime) => runtime.evaluateGeminiDecision,
  });
}
