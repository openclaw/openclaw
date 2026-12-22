import type { DecisionProviderV2 } from "openclaw/plugin-sdk/decisions";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { OMLX_PROVIDER_ID } from "./defaults.js";

const loadRuntime = createLazyRuntimeModule(() => import("./decision-provider.runtime.js"));

export function buildOmlxDecisionProvider(): DecisionProviderV2 {
  return {
    id: OMLX_PROVIDER_ID,
    contractVersion: 2,
    async evaluate(batch, context) {
      context.signal.throwIfAborted();
      const { evaluateOmlxDecision } = await loadRuntime();
      context.signal.throwIfAborted();
      return evaluateOmlxDecision(batch, context);
    },
  };
}
