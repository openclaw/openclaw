import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderRuntimeModel,
  ProviderThinkingProfile,
} from "openclaw/plugin-sdk/plugin-entry";
import type {
  ProviderFastModePolicyContext,
  ProviderNativeWebSearchPolicyContext,
  ProviderResponseModelEquivalenceContext,
} from "openclaw/plugin-sdk/provider-model-types";
import {
  asOptionalRecord,
  normalizeTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";

export const CLAWROUTER_ROUTE_METADATA_KEY = "clawrouterRoute";

export function isResponseModelEquivalent(params: ProviderResponseModelEquivalenceContext) {
  if (params.provider.trim().toLowerCase() !== "clawrouter") {
    return false;
  }
  const separator = params.requestedModelId.indexOf("/");
  const upstream = separator > 0 ? params.requestedModelId.slice(separator + 1) : "";
  return upstream.length > 0 && params.responseModelId === upstream;
}

export function resolveNativeWebSearch(ctx: ProviderNativeWebSearchPolicyContext): boolean {
  const searchProvider = ctx.config?.tools?.web?.search?.provider?.trim().toLowerCase();
  const route = asOptionalRecord(ctx.modelParams?.[CLAWROUTER_ROUTE_METADATA_KEY]);
  return (
    ctx.provider === "clawrouter" &&
    ctx.config?.tools?.web?.search?.enabled !== false &&
    (!searchProvider || searchProvider === "auto" || searchProvider === "openai") &&
    ctx.api === "openai-responses" &&
    route?.api === ctx.api &&
    route.baseUrl === ctx.baseUrl &&
    route.hostedWebSearch === true
  );
}

export function resolveClawRouterServiceTiers(
  model: Pick<ProviderRuntimeModel, "api" | "baseUrl" | "params">,
): string[] | undefined {
  const route = asOptionalRecord(model.params?.[CLAWROUTER_ROUTE_METADATA_KEY]);
  if (
    model.api !== "openai-responses" ||
    route?.api !== model.api ||
    route.baseUrl !== model.baseUrl
  ) {
    return undefined;
  }
  if (Array.isArray(route.permittedServiceTiers)) {
    return normalizeTrimmedStringList(route.permittedServiceTiers);
  }
  const tiers = normalizeTrimmedStringList(route.serviceTiers);
  return tiers.length > 0 ? tiers : undefined;
}

export function resolveServiceTiers(
  ctx: ProviderFastModePolicyContext,
): readonly string[] | undefined {
  if (ctx.provider !== "clawrouter" || ctx.runtimeId !== "openclaw") {
    return undefined;
  }
  return resolveClawRouterServiceTiers({
    api: ctx.api ?? "",
    baseUrl: ctx.baseUrl ?? "",
    params: ctx.modelParams,
  });
}

export function resolveFastModeSupport(ctx: ProviderFastModePolicyContext): boolean | undefined {
  if (ctx.runtimeId !== "openclaw") {
    return undefined;
  }
  return resolveServiceTiers(ctx)?.includes("priority") ?? false;
}

export const CLAWROUTER_REASONING_EFFORT_LEVELS = [
  ["none", "off"],
  ["minimal", "minimal"],
  ["low", "low"],
  ["medium", "medium"],
  ["high", "high"],
  ["xhigh", "xhigh"],
  ["max", "max"],
] as const;
type CatalogReasoningEffort = (typeof CLAWROUTER_REASONING_EFFORT_LEVELS)[number][0];

export function normalizeClawRouterReasoningEfforts(
  value: unknown,
): CatalogReasoningEffort[] | undefined {
  if (!Array.isArray(value) || value.length > CLAWROUTER_REASONING_EFFORT_LEVELS.length) {
    return undefined;
  }
  const advertised = new Set(value);
  const efforts = CLAWROUTER_REASONING_EFFORT_LEVELS.filter(([effort]) =>
    advertised.has(effort),
  ).map(([effort]) => effort);
  return efforts.length > 0 ? efforts : undefined;
}

export function supportsPersistentReasoning(ctx: ProviderDefaultThinkingPolicyContext): boolean {
  if (
    ctx.provider !== "clawrouter" ||
    ctx.api !== "openai-responses" ||
    ctx.modelId !== "openai/gpt-6.3-astra" ||
    ctx.reasoning === false ||
    ctx.compat?.supportsReasoningEffort === false
  ) {
    return false;
  }
  const route = ctx.params?.[CLAWROUTER_ROUTE_METADATA_KEY];
  if (route !== undefined) {
    const metadata = asOptionalRecord(route);
    return (
      metadata?.api === ctx.api &&
      metadata.baseUrl === ctx.baseUrl &&
      metadata.persistentReasoningDeadline === "24h"
    );
  }
  return (
    !ctx.catalogReasoningEfforts &&
    (ctx.compat?.thinkingLevels?.includes("persistent") ??
      ctx.compat?.supportedReasoningEfforts?.includes("max") ??
      false)
  );
}

export function resolveThinkingProfile(
  ctx: ProviderDefaultThinkingPolicyContext,
): ProviderThinkingProfile | undefined {
  const efforts = normalizeClawRouterReasoningEfforts(ctx.compat?.supportedReasoningEfforts);
  if (!efforts) {
    return undefined;
  }
  const supported = new Set(efforts);
  const levels: Array<ProviderThinkingProfile["levels"][number]> =
    CLAWROUTER_REASONING_EFFORT_LEVELS.filter(([effort]) => supported.has(effort)).map(
      ([, id]) => ({ id }),
    );
  const runtime = ctx.agentRuntime?.trim().toLowerCase();
  if (
    levels.some((level) => level.id === "max") &&
    (runtime === "openclaw" || runtime === "auto")
  ) {
    levels.push({ id: "ultra" });
  }
  if (runtime === "openclaw" && supportsPersistentReasoning(ctx)) {
    levels.push({ id: "persistent" });
  }
  return { levels };
}
