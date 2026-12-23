import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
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

function hostedRoute(ctx: ProviderNativeWebSearchPolicyContext) {
  const route = asOptionalRecord(ctx.modelParams?.[CLAWROUTER_ROUTE_METADATA_KEY]);
  return ctx.provider === "clawrouter" &&
    route &&
    route.api === ctx.api &&
    route.baseUrl === ctx.baseUrl
    ? route
    : undefined;
}

export function resolveNativeWebFetch(ctx: ProviderNativeWebSearchPolicyContext): boolean {
  const fetch = ctx.config?.tools?.web?.fetch;
  return (
    fetch?.enabled !== false &&
    !fetch?.provider?.trim() &&
    !fetch?.ssrfPolicy?.blockedHostnames?.length &&
    ctx.api === "anthropic-messages" &&
    hostedRoute(ctx)?.hostedWebFetch === true
  );
}

export function resolveNativeWebSearch(ctx: ProviderNativeWebSearchPolicyContext): boolean {
  const searchProvider = ctx.config?.tools?.web?.search?.provider?.trim().toLowerCase();
  return (
    ctx.config?.tools?.web?.search?.enabled !== false &&
    (!searchProvider || searchProvider === "auto" || searchProvider === "openai") &&
    (ctx.api === "openai-responses" || ctx.api === "anthropic-messages") &&
    hostedRoute(ctx)?.hostedWebSearch === true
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
