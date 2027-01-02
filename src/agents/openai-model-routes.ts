import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { ModelApi } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  ProviderModelRouteResolution,
  ProviderModelRouteAuthRequirement,
  ProviderModelRouteSource,
  ProviderResolveModelRoutesContext,
  ProviderRouteOverridePresence,
} from "../plugin-sdk/provider-model-types.js";
import { createProviderModelRoutesResolver } from "../plugins/provider-model-routes.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { resolveModelRouteIntent } from "./model-runtime-policy.js";
import type { ProviderModelAuthSourcePlan } from "./provider-model-auth-source-plan.js";
import { selectProviderModelRouteAuth } from "./provider-model-route-auth.js";
import { createProviderModelCatalogRoutePolicy } from "./provider-model-route.js";

export {
  createModelCatalogIdentityKeyResolver,
  resolveModelCatalogIdentityKey,
} from "./model-catalog-lookup.js";

const OPENAI_PROVIDER_ID = "openai";

export function createOpenAIModelRoutesResolver(
  params: {
    config?: OpenClawConfig;
    agentId?: string;
    primaryModel?: ProviderModelRef;
    resolveProfileAuthMode?: (profileId: string) => string | undefined;
    resolveProfileAuthFlow?: (profileId: string) => string | undefined;
    env?: Readonly<Record<string, string | undefined>>;
    requestTransportOverrides?: ProviderRouteOverridePresence;
  },
  resolveRoutes = createProviderModelRoutesResolver({
    provider: OPENAI_PROVIDER_ID,
    config: params.config,
    env: params.env,
    requestTransportOverrides: params.requestTransportOverrides,
  }),
) {
  return (observed: {
    modelId?: string;
    api?: string | null;
    baseUrl?: unknown;
    observedRoutes?: readonly ProviderModelRouteSource[];
    routeIntent?: ProviderResolveModelRoutesContext["routeIntent"];
    pinnedAuthRequirement?: ProviderModelRouteAuthRequirement;
  }) => {
    const routeIntent =
      observed.routeIntent ??
      resolveModelRouteIntent({
        config: params.config,
        provider: OPENAI_PROVIDER_ID,
        modelId: observed.modelId,
        agentId: params.agentId,
        primaryModel: params.primaryModel,
        resolveProfileAuthMode: params.resolveProfileAuthMode,
        resolveProfileAuthFlow: params.resolveProfileAuthFlow,
      });
    return resolveRoutes({
      modelId: observed.modelId ? splitTrailingAuthProfile(observed.modelId).model : undefined,
      requestTransportOverrides: params.requestTransportOverrides,
      routeIntent:
        routeIntent?.source === "inherited" &&
        routeIntent.authRequirement &&
        observed.pinnedAuthRequirement &&
        routeIntent.authRequirement !== observed.pinnedAuthRequirement
          ? { ...routeIntent, authRequirement: observed.pinnedAuthRequirement, source: "explicit" }
          : routeIntent,
      observedRoutes:
        observed.observedRoutes ??
        (observed.api != null || (observed.baseUrl !== undefined && observed.baseUrl !== null)
          ? [
              {
                api: observed.api as ModelApi | null | undefined,
                baseUrl: observed.baseUrl,
              },
            ]
          : undefined),
    });
  };
}

export function selectOpenAIModelRouteAuth(params: {
  resolution: Parameters<typeof selectProviderModelRouteAuth>[0]["resolution"];
  sourcePlan: ProviderModelAuthSourcePlan;
  configuredAuthMode?: string;
  runtimeAuthOwner?: { id: string };
  allowNativeAuthOnSingleRoute?: boolean;
}) {
  return selectProviderModelRouteAuth({ provider: OPENAI_PROVIDER_ID, ...params });
}

export const openAIModelCatalogRoutePolicy =
  createProviderModelCatalogRoutePolicy(OPENAI_PROVIDER_ID);

export function resolveOpenAIModelRoutes(
  params: {
    provider?: string;
    modelId?: string;
    api?: string | null;
    baseUrl?: unknown;
    observedRoutes?: readonly ProviderModelRouteSource[];
    config?: OpenClawConfig;
    agentId?: string;
    primaryModel?: ProviderModelRef;
    resolveProfileAuthMode?: (profileId: string) => string | undefined;
    resolveProfileAuthFlow?: (profileId: string) => string | undefined;
    env?: Readonly<Record<string, string | undefined>>;
    requestTransportOverrides?: ProviderRouteOverridePresence;
    routeIntent?: ProviderResolveModelRoutesContext["routeIntent"];
    pinnedAuthRequirement?: ProviderModelRouteAuthRequirement;
  },
  resolveProviderRoutes?: ReturnType<typeof createProviderModelRoutesResolver>,
): ProviderModelRouteResolution | null {
  if (normalizeProviderId(params.provider ?? "") !== OPENAI_PROVIDER_ID) {
    return null;
  }
  return createOpenAIModelRoutesResolver(
    {
      config: params.config,
      agentId: params.agentId,
      primaryModel: params.primaryModel,
      resolveProfileAuthMode: params.resolveProfileAuthMode,
      resolveProfileAuthFlow: params.resolveProfileAuthFlow,
      env: params.env,
      requestTransportOverrides: params.requestTransportOverrides,
    },
    resolveProviderRoutes,
  )({
    modelId: params.modelId,
    api: params.api as ModelApi | null | undefined,
    baseUrl: params.baseUrl,
    observedRoutes: params.observedRoutes,
    routeIntent: params.routeIntent,
    pinnedAuthRequirement: params.pinnedAuthRequirement,
  });
}
