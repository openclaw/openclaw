import { isDefaultAgentRuntimeId, normalizeOptionalAgentRuntimeId } from "../agent-runtime-id.js";
import { resolveAgentHarnessPolicy, type AgentHarnessPolicy } from "./policy.js";
import { getRegisteredAgentHarness } from "./registry.js";
import { resolveAgentHarnessSupport } from "./route-support.js";
import { buildAgentHarnessSupportContext } from "./support.js";
import type { AgentHarnessSupport, AgentHarnessSupportContext } from "./types.js";

type AgentHarnessAvailabilityParams = Parameters<typeof resolveAgentHarnessPolicy>[0] & {
  modelProvider?: AgentHarnessSupportContext["modelProvider"];
  mode?: "execution" | "projection";
  agentHarnessId?: string;
  agentHarnessRuntimeOverride?: string;
  preparedModelProvider?: boolean;
  resolveProviderOwnership?: () => Parameters<
    typeof buildAgentHarnessSupportContext
  >[0]["providerOwnership"];
};

type AgentHarnessAvailabilityDecision = {
  kind: "available" | "implicit-unavailable" | "implicit-unsupported" | "declared-fallback";
  policy: AgentHarnessPolicy;
  support?: AgentHarnessSupport;
  routePolicyCompatible?: boolean;
};

export function resolveAvailableAgentHarnessPolicy(
  params: AgentHarnessAvailabilityParams,
): AgentHarnessPolicy {
  return resolveAgentHarnessAvailabilityDecision(params).policy;
}

export function resolveAgentHarnessAvailabilityDecision(
  params: AgentHarnessAvailabilityParams,
): AgentHarnessAvailabilityDecision {
  const configured = resolveAgentHarnessPolicy({
    ...params,
    modelApi: params.modelProvider?.api ?? params.modelApi,
    modelBaseUrl: params.modelProvider?.baseUrl ?? params.modelBaseUrl,
    requestTransportOverrides:
      params.modelProvider?.requestTransportOverrides ?? params.requestTransportOverrides,
  });
  const pinnedHarnessId = normalizeOptionalAgentRuntimeId(params.agentHarnessId);
  const runtimeOverride =
    pinnedHarnessId ?? normalizeOptionalAgentRuntimeId(params.agentHarnessRuntimeOverride);
  const policy: AgentHarnessPolicy =
    runtimeOverride && !isDefaultAgentRuntimeId(runtimeOverride)
      ? { ...configured, runtime: runtimeOverride, runtimeSource: "model" }
      : configured;
  const implicit = policy.runtime === "codex" && policy.runtimeSource === "implicit";
  if (policy.runtime === "auto" || policy.runtime === "openclaw") {
    return { kind: "available", policy };
  }
  const registered = getRegisteredAgentHarness(policy.runtime);
  if (!registered) {
    return implicit && params.mode !== "projection"
      ? { kind: "implicit-unavailable", policy: { ...policy, runtime: "openclaw" } }
      : { kind: "available", policy };
  }
  if (pinnedHarnessId === policy.runtime && !params.preparedModelProvider) {
    return { kind: "available", policy };
  }
  const provider = params.provider?.trim() ?? "";
  if (params.provider === undefined) {
    return { kind: "available", policy };
  }
  const supportContext = buildAgentHarnessSupportContext({
    ...params,
    provider,
    requestedRuntime: policy.runtime,
    providerOwnership: params.resolveProviderOwnership?.(),
  });
  const routePolicyCompatible =
    supportContext.modelProvider?.runtimePolicy?.compatibleIds?.includes(policy.runtime) === true;
  const support = resolveAgentHarnessSupport(
    registered.harness,
    supportContext,
    params.mode === "projection",
  );
  if (!support.supported && !policy.forcedByEnvironment) {
    if (implicit || support.fallbackRuntime === "openclaw") {
      return {
        kind: implicit ? "implicit-unsupported" : "declared-fallback",
        policy: { ...policy, runtime: "openclaw" },
        support,
        routePolicyCompatible,
      };
    }
  }
  return { kind: "available", policy, support, routePolicyCompatible };
}
