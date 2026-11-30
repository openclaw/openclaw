import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  ModelApi,
  ProviderModelRouteAuthRequirement,
  ProviderModelRouteCandidate,
  ProviderModelRouteResolution,
  ProviderModelRouteSource,
  ProviderResolveModelRoutesContext,
  ProviderRouteOverridePresence,
} from "../plugin-sdk/provider-model-types.js";
import {
  createProviderModelRoutesResolver,
  type ProviderModelRoutesResolver,
} from "../plugins/provider-model-routes.js";
import { resolveAuthProfileEligibility } from "./auth-profiles/order.js";
import type { RuntimeAuthMaterialization } from "./auth-profiles/runtime-materializations.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { FailoverError, resolveFailoverStatus } from "./failover-error.js";
import type { CreateModelAuthAvailabilityResolverParams } from "./model-auth-availability.types.js";
import {
  createOpenAIModelRoutesResolver,
  resolveOpenAIModelRoutes,
} from "./openai-model-routes.js";
import type { ProviderAuthAliasLookupParams } from "./provider-auth-aliases.js";
import {
  buildProviderModelAuthSourcePlan,
  type ProviderModelAuthProfileSource,
  type ProviderModelAuthSourcePlan,
} from "./provider-model-auth-source-plan.js";
import {
  resolveProviderModelRouteAuthRequirement,
  selectProviderModelRouteAuth,
  type ProviderModelRouteAuthDecision,
} from "./provider-model-route-auth.js";
import { modelMatchesProviderModelRoute } from "./provider-model-route.js";

type RouteObservation = {
  modelId?: string;
  api?: string | null;
  baseUrl?: unknown;
  observedRoutes?: readonly ProviderModelRouteSource[];
  routeIntent?: ProviderResolveModelRoutesContext["routeIntent"];
  pinnedAuthRequirement?: ProviderModelRouteAuthRequirement;
};
type ObservedRoutesResolver = (observed: RouteObservation) => ProviderModelRouteResolution | null;
type RouteResolverOptions = {
  config?: OpenClawConfig;
  agentId?: string;
  primaryModel?: ProviderModelRef;
  resolveProfileAuthMode?: (profileId: string) => string | undefined;
  resolveProfileAuthFlow?: (profileId: string) => string | undefined;
  env?: Readonly<Record<string, string | undefined>>;
  requestTransportOverrides?: ProviderRouteOverridePresence;
};
type RouteLookup = RouteObservation & { provider: string };
type AuthRoutesResolver = (observed: RouteLookup) => ProviderModelRouteResolution | null;

/** Resolves any provider while preserving OpenAI's inherited route-intent adapter. */
export function resolveProviderModelAuthRoutes(
  params: RouteLookup & RouteResolverOptions,
  prepared?: { openai: ObservedRoutesResolver; provider: ProviderModelRoutesResolver },
): ProviderModelRouteResolution | null {
  if (normalizeProviderId(params.provider) === "openai") {
    return prepared ? prepared.openai(params) : resolveOpenAIModelRoutes(params);
  }
  const resolveRoutes = prepared?.provider ?? createProviderModelRoutesResolver(params);
  return resolveRoutes({
    modelId: params.modelId,
    routeIntent: params.routeIntent,
    observedRoutes: params.observedRoutes ?? [
      // SAFETY: an observed model api is an opaque transport id; provider route owners validate it.
      { api: params.api as ModelApi | null | undefined, baseUrl: params.baseUrl },
    ],
  });
}

/** Shares provider/config indexes, never credential or account decisions. */
export function createProviderModelAuthRoutesResolver(
  params: RouteResolverOptions & {
    routeResolverFactory?: typeof createOpenAIModelRoutesResolver;
    resolveOpenAIProviderRoutes: ProviderModelRoutesResolver;
  },
): AuthRoutesResolver {
  const openai = (params.routeResolverFactory ?? createOpenAIModelRoutesResolver)(
    params,
    params.resolveOpenAIProviderRoutes,
  );
  const providers = new Map([["openai", params.resolveOpenAIProviderRoutes]]);
  return (observed) => {
    const provider = normalizeProviderId(observed.provider);
    let resolveRoutes = providers.get(provider);
    if (!resolveRoutes) {
      resolveRoutes = createProviderModelRoutesResolver({ ...params, provider });
      providers.set(provider, resolveRoutes);
    }
    return resolveProviderModelAuthRoutes(
      { ...params, ...observed },
      { openai, provider: resolveRoutes },
    );
  };
}

type FenceContext = {
  resolution: ProviderModelRouteResolution | null | undefined;
  sourcePlan: ProviderModelAuthSourcePlan;
  configuredAuthMode?: string;
};
type FencedAutomaticContext = FenceContext & {
  resolution: Extract<ProviderModelRouteResolution, { kind: "routes" }>;
  sourcePlan: Extract<ProviderModelAuthSourcePlan, { kind: "automatic" }>;
};

export function isAutomaticProviderModelRouteFenced(
  params: FenceContext,
): params is FencedAutomaticContext {
  return (
    params.resolution?.kind === "routes" &&
    params.resolution.keepAuthRequirement === true &&
    params.sourcePlan.kind === "automatic" &&
    !params.sourcePlan.profiles.explicitOrder &&
    !params.configuredAuthMode
  );
}

type StoredFenceContext = FenceContext & {
  provider: string;
  config?: OpenClawConfig;
  store?: AuthProfileStore;
  authAliasLookupParams?: ProviderAuthAliasLookupParams;
  now?: number;
};

/** Ended grants still choose the billing class, but can never supply credentials. */
export function retainProviderModelRouteFenceProfiles(
  params: StoredFenceContext & {
    resolveProfile: (profileId: string) => ProviderModelAuthProfileSource;
    storedProfiles?: AuthProfileStore["profiles"];
    preferredProfileId?: string;
  },
): ProviderModelAuthSourcePlan {
  if (!isAutomaticProviderModelRouteFenced(params) || !params.store) {
    return params.sourcePlan;
  }
  const { sourcePlan, store } = params;
  const unavailableProfiles = Object.keys(params.storedProfiles ?? store.profiles).flatMap(
    (profileId) => {
      if (sourcePlan.orderedProfiles.some((source) => source.profileId === profileId)) {
        return [];
      }
      const { reasonCode } = resolveAuthProfileEligibility({
        cfg: params.config,
        authAliasLookupParams: params.authAliasLookupParams,
        store,
        provider: params.provider,
        profileId,
        now: params.now,
      });
      return reasonCode === "expired" || reasonCode === "refresh_failed"
        ? [{ ...params.resolveProfile(profileId), readiness: "unavailable" as const }]
        : [];
    },
  );
  return unavailableProfiles.length > 0
    ? buildProviderModelAuthSourcePlan({
        ...sourcePlan,
        profiles: [...sourcePlan.orderedProfiles, ...unavailableProfiles],
        preferredProfileId: params.preferredProfileId,
        declaredProfileCount: sourcePlan.declaredProfileCount + unavailableProfiles.length,
      })
    : sourcePlan;
}

export function resolveProviderModelRouteFenceError(
  params: StoredFenceContext & {
    modelId: string;
    decision: Extract<ProviderModelRouteAuthDecision, { kind: "rejected" }>;
  },
): FailoverError | undefined {
  const source = params.decision.source;
  if (
    !isAutomaticProviderModelRouteFenced(params) ||
    source?.readiness !== "unavailable" ||
    !params.store
  ) {
    return undefined;
  }
  const { reasonCode } = resolveAuthProfileEligibility({
    cfg: params.config,
    authAliasLookupParams: params.authAliasLookupParams,
    store: params.store,
    provider: params.provider,
    profileId: source.profileId,
  });
  return reasonCode === "expired" || reasonCode === "refresh_failed"
    ? new FailoverError(
        `Auth profile "${source.profileId}" is unavailable (${reasonCode}). Sign in again.`,
        {
          reason: "auth",
          status: resolveFailoverStatus("auth"),
          provider: params.provider,
          model: params.modelId,
          profileId: source.profileId,
        },
      )
    : undefined;
}

export function providerModelRouteMaterializationRespectsAuthFence(
  params: FenceContext & {
    resolution: Extract<ProviderModelRouteResolution, { kind: "routes" }>;
    decision: ProviderModelRouteAuthDecision;
    materializedRequirement?: ProviderModelRouteAuthRequirement;
  },
): boolean {
  const { decision, resolution, materializedRequirement } = params;
  const selectedRequirement =
    decision.kind === "selected"
      ? decision.selection.route.authRequirement
      : decision.kind === "rejected"
        ? (decision.route?.authRequirement ??
          resolveProviderModelRouteAuthRequirement(
            decision.source?.mode,
            decision.source?.authRequirement,
          ))
        : undefined;
  if (
    decision.kind === "selected" &&
    decision.selection.kind === "selected" &&
    selectedRequirement === resolution.preferredAuthRequirement &&
    selectedRequirement !== materializedRequirement
  ) {
    return false;
  }
  return (
    !isAutomaticProviderModelRouteFenced(params) ||
    (decision.kind !== "rejected" &&
      (selectedRequirement === undefined || selectedRequirement === materializedRequirement))
  );
}

export function matchesProviderModelRouteMaterialization(params: {
  provider: string;
  fact: RuntimeAuthMaterialization;
  route: ProviderModelRouteCandidate;
  authRequirement?: ProviderModelRouteAuthRequirement | null;
}): boolean {
  const { fact, route } = params;
  return (
    resolveProviderModelRouteAuthRequirement(fact.authMode, params.authRequirement) ===
      route.authRequirement &&
    route.runtimePolicy?.compatibleIds.some(
      (runtimeId) => runtimeId.trim().toLowerCase() === fact.runtimeOwnerId,
    ) === true &&
    route.api.toLowerCase() === fact.modelApi &&
    route.requestTransportOverrides === fact.requestTransportOverrides &&
    modelMatchesProviderModelRoute({
      provider: params.provider,
      api: fact.modelApi,
      baseUrl: fact.modelBaseUrl,
      route,
    })
  );
}

/** A missing subscription entitlement cannot bypass an automatic billing fence. */
export function resolveProviderModelRouteAccountEntitlement(
  params: FenceContext & {
    provider: string;
    modelId?: string;
    resolution: Extract<ProviderModelRouteResolution, { kind: "routes" }>;
    decision: ProviderModelRouteAuthDecision;
    accountListedModelIds: CreateModelAuthAvailabilityResolverParams["accountListedModelIds"];
  },
):
  | {
      availability: false;
      routeResolution: Extract<ProviderModelRouteResolution, { kind: "routes" }>;
      selectedRoute: ProviderModelRouteCandidate;
    }
  | undefined {
  const { decision, resolution, sourcePlan, configuredAuthMode, provider } = params;
  if (
    resolution.routes.length < 2 ||
    decision.kind !== "selected" ||
    decision.selection.kind !== "selected" ||
    decision.selection.route.authRequirement !== "subscription"
  ) {
    return undefined;
  }
  const listed = params.accountListedModelIds?.(
    provider,
    decision.selection.source.kind === "profile" ? decision.selection.source.profileId : undefined,
  );
  if (!listed || listed.has(normalizeLowercaseStringOrEmpty(params.modelId))) {
    return undefined;
  }
  // Preserve unfenced API-key backup when the subscription listing does not entitle this id.
  const [first, ...rest] = resolution.routes.filter(
    (route) => route.authRequirement !== "subscription",
  );
  const platform = first
    ? selectProviderModelRouteAuth({
        provider,
        resolution: { ...resolution, routes: [first, ...rest] },
        sourcePlan,
        configuredAuthMode,
      })
    : undefined;
  if (
    isAutomaticProviderModelRouteFenced(params) ||
    platform?.kind !== "selected" ||
    platform.selection.kind !== "selected"
  ) {
    // The account is signed in, so sign-in or API-key guidance would mislead.
    return {
      availability: false,
      routeResolution: resolution,
      selectedRoute: decision.selection.route,
    };
  }
  return undefined;
}
