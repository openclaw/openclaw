import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveEmbeddedCyberFailoverConfig } from "./embedded-agent-runner/embedded-cyber-failover.js";
import { resolveModelCandidateChain } from "./model-fallback-candidates.js";
import { prepareModelFallbackRateLimit } from "./model-fallback-rate-limit.js";
import type { RunWithModelFallbackParams } from "./model-fallback-runner.types.js";
import { planStickySessionFallback } from "./model-fallback-sticky.js";
import type { ModelFallbackCandidate } from "./model-fallback.types.js";
import type { PreparedOperatorModelPolicy } from "./operator-model-policy.types.js";

type Selection = Pick<
  RunWithModelFallbackParams<unknown>,
  | "cfg"
  | "agentId"
  | "sessionKey"
  | "sessionId"
  | "provider"
  | "model"
  | "manifestPlugins"
  | "userLockedAuthProfileId"
  | "fallbacksOverride"
  | "requestedRouteResolution"
  | "resolveAgentHarnessRuntimeOverride"
>;

export function planModelFallback(
  params: Selection &
    Pick<
      RunWithModelFallbackParams<unknown>,
      "agentDir" | "stickySessionFallback" | "stickyRefusalFallback"
    >,
  operatorModelPolicy?: PreparedOperatorModelPolicy,
) {
  const chain = resolveModelCandidateChain(params);
  const allowed = operatorModelPolicy ? chain.filter(operatorModelPolicy.allows) : chain;
  const stickyFallback = planStickySessionFallback(params, allowed);
  const candidates = stickyFallback?.candidates ?? allowed;
  return {
    candidates,
    stickyFallback,
    orderByRateLimit(authStore: AuthProfileStore | null) {
      return prepareModelFallbackRateLimit(candidates, { ...params, authStore });
    },
  };
}

export function previewModelFallbackAttempt(
  params: Selection & {
    agentId: string;
    authStore: AuthProfileStore | null;
    operatorModelPolicy?: PreparedOperatorModelPolicy;
  },
): ModelFallbackCandidate | undefined {
  const plan = planModelFallback(
    {
      ...params,
      stickySessionFallback: true,
      stickyRefusalFallback: resolveEmbeddedCyberFailoverConfig(params.cfg).mode === "auto",
    },
    params.operatorModelPolicy,
  );
  return plan.orderByRateLimit(params.authStore).candidates[0];
}
