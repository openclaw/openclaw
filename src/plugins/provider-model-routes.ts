/** Generic adapter for provider-owned model route public artifacts. */
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  isDefaultAgentRuntimeId,
  normalizeOptionalAgentRuntimeId,
} from "../agents/agent-runtime-id.js";
import {
  createModelProviderRouteOverrideResolver,
  resolveMergedModelProviderConfig,
  resolveMergedModelProviderModels,
} from "../config/model-provider-config.js";
import { projectConfigOntoRuntimeSourceSnapshot } from "../config/runtime-source-projection.js";
import type { ModelApi, ModelDefinitionConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  ProviderModelRouteResolution,
  ProviderModelRouteSource,
  ProviderResolveModelRoutesContext,
  ProviderRouteOverridePresence,
} from "../plugin-sdk/provider-model-types.js";
import { getCurrentPluginMetadataSnapshotRequiredRuntime } from "./plugin-metadata-snapshot-required.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import {
  resolveDirectBundledProviderPolicySurface,
  type BundledProviderPolicySurface,
} from "./provider-policy-surface.js";
import {
  prepareTrustedExternalProviderPolicySurfaces,
  resolveProviderPolicySurface,
} from "./provider-public-artifacts.js";

type ProviderModelRouteObservation = {
  modelId?: string;
  observedRoutes?: readonly ProviderModelRouteSource[];
  routeIntent?: ProviderResolveModelRoutesContext["routeIntent"];
  requestTransportOverrides?: ProviderRouteOverridePresence;
};

export type ProviderModelRoutesResolver = (
  observed?: ProviderModelRouteObservation,
) => ProviderModelRouteResolution | null;

function currentProviderModelPolicyMetadata() {
  return getCurrentPluginMetadataSnapshotRequiredRuntime({
    allowScopedSnapshot: true,
    allowWorkspaceScopedSnapshot: true,
  });
}

/** Doctor's source custody needs installed owners prepared before synchronous identity reads. */
export async function prepareProviderModelPolicySurfaces(): Promise<void> {
  const metadata = currentProviderModelPolicyMetadata();
  if (metadata) {
    await prepareTrustedExternalProviderPolicySurfaces(metadata);
  }
}

/** Resolves policy through the bundled or selected trusted installed owner. */
export function resolveProviderModelPolicySurface(
  providerId: string,
  metadataSnapshot?: Pick<PluginMetadataSnapshot, "plugins">,
) {
  const provider = normalizeProviderId(providerId);
  const bundled = resolveDirectBundledProviderPolicySurface(provider);
  if (bundled) {
    return bundled;
  }
  const metadata = metadataSnapshot ?? currentProviderModelPolicyMetadata();
  return metadata
    ? resolveProviderPolicySurface(provider, {
        manifestRegistry: metadata,
        directSurface: bundled,
      })
    : null;
}

/** Binds one provider's identity facts for an authored-row lookup. */
export function createProviderModelCatalogIdNormalizer(
  providerId: string,
  metadataSnapshot?: Pick<PluginMetadataSnapshot, "plugins">,
) {
  const provider = normalizeProviderId(providerId);
  const surface = provider ? resolveProviderModelPolicySurface(provider, metadataSnapshot) : null;
  return (modelId: string) =>
    resolveProviderModelCatalogId({ provider, modelId, surface }) ?? modelId;
}

/** Resolves provider-owned catalog id equivalence without loading its runtime. */
export function resolveProviderModelCatalogId(params: {
  provider: string;
  modelId: string;
  surface?: BundledProviderPolicySurface | null;
}): string | null {
  const provider = normalizeProviderId(params.provider);
  const surface =
    params.surface === undefined ? resolveProviderModelPolicySurface(provider) : params.surface;
  const normalized = surface?.normalizeModelCatalogId?.({
    provider,
    modelId: params.modelId,
  });
  return typeof normalized === "string" && normalized.trim() ? normalized.trim() : null;
}

function normalizeModelId(
  provider: string,
  modelId: string | undefined,
  surface?: BundledProviderPolicySurface | null,
): string | undefined {
  const trimmed = modelId?.trim();
  if (!trimmed) {
    return undefined;
  }
  const canonical = surface?.normalizeModelCatalogId?.({ provider, modelId: trimmed });
  return typeof canonical === "string" && canonical.trim() ? canonical.trim() : trimmed;
}

function projectConfiguredModelRoute(model: ModelDefinitionConfig): ProviderModelRouteSource {
  return {
    ...(Object.hasOwn(model, "api") ? { api: model.api } : {}),
    ...(Object.hasOwn(model, "baseUrl") ? { baseUrl: model.baseUrl } : {}),
  };
}

/** Captures one provider artifact and config view for repeated row resolution. */
export function createProviderModelRoutesResolver(params: {
  provider: string;
  capability?: string;
  config?: OpenClawConfig;
  env?: Readonly<Record<string, string | undefined>>;
  requestTransportOverrides?: ProviderRouteOverridePresence;
  surface?: BundledProviderPolicySurface | null;
  routeIntent?: ProviderResolveModelRoutesContext["routeIntent"];
}): ProviderModelRoutesResolver {
  const provider = normalizeProviderId(params.provider);
  if (!provider) {
    return () => null;
  }
  // Use the selected metadata generation; runtime lookups must not discover plugins.
  const surface =
    params.surface === undefined ? resolveProviderModelPolicySurface(provider) : params.surface;
  const resolveModelRoutes = surface?.resolveModelRoutes;
  if (!resolveModelRoutes) {
    return () => null;
  }
  const providerConfig = resolveMergedModelProviderConfig(params.config, provider);
  const configuredProvider = providerConfig
    ? { api: providerConfig.api, baseUrl: providerConfig.baseUrl }
    : undefined;
  const providerRuntimeId = providerConfig?.agentRuntime?.id?.trim();
  const canonicalizeModelId = (modelId: string) =>
    normalizeModelId(provider, modelId, surface) ?? modelId.trim();
  const configuredModels = new Map<
    string,
    { route: ProviderModelRouteSource; runtimeId: string | undefined }
  >();
  for (const [modelId, model] of resolveMergedModelProviderModels({
    models: providerConfig?.models,
    normalizeModelId: canonicalizeModelId,
  })) {
    configuredModels.set(modelId, {
      route: projectConfiguredModelRoute(model),
      runtimeId: model.agentRuntime?.id?.trim(),
    });
  }
  const resolveRouteOverridePresence =
    params.requestTransportOverrides === "present"
      ? () => "present" as const
      : createModelProviderRouteOverrideResolver({
          provider,
          // Runtime defaults are metadata, not authored request overrides.
          authoredConfig: params.config
            ? projectConfigOntoRuntimeSourceSnapshot(params.config)
            : undefined,
          canonicalizeModelId,
        });
  const providerRouteOverridePresence = resolveRouteOverridePresence();
  const routeOverridePresenceByModel = new Map<string, ProviderRouteOverridePresence>();
  for (const modelId of configuredModels.keys()) {
    routeOverridePresenceByModel.set(modelId, resolveRouteOverridePresence(modelId));
  }
  const env = params.env ?? process.env;

  return (observed) => {
    const modelId = normalizeModelId(provider, observed?.modelId, surface);
    const configuredModel = modelId ? configuredModels.get(modelId) : undefined;
    const configuredRuntimeId = normalizeOptionalAgentRuntimeId(
      configuredModel?.runtimeId || providerRuntimeId,
    );
    const preparedIntent = observed?.routeIntent ?? params.routeIntent;
    const routeIntent =
      preparedIntent?.source === "explicit"
        ? preparedIntent
        : configuredRuntimeId && !isDefaultAgentRuntimeId(configuredRuntimeId)
          ? { runtimeId: configuredRuntimeId, source: "explicit" as const }
          : preparedIntent;
    const requestTransportOverrides =
      observed?.requestTransportOverrides === "present"
        ? "present"
        : modelId
          ? (routeOverridePresenceByModel.get(modelId) ?? providerRouteOverridePresence)
          : providerRouteOverridePresence;
    const observedRoutes = observed?.observedRoutes?.filter(
      (route) => route.api != null || (route.baseUrl !== undefined && route.baseUrl !== null),
    );
    return (
      resolveModelRoutes({
        provider,
        ...(params.capability ? { capability: params.capability } : {}),
        ...(modelId ? { modelId } : {}),
        requestTransportOverrides,
        ...(configuredModel ? { configuredModel: configuredModel.route } : {}),
        ...(configuredProvider ? { configuredProvider } : {}),
        ...(routeIntent ? { routeIntent } : {}),
        env,
        ...(observedRoutes && observedRoutes.length > 0 ? { observedRoutes } : {}),
      }) ?? null
    );
  };
}

/** Resolves one model route through its bundled provider public artifact. */
export function resolveProviderModelRoutes(params: {
  provider: string;
  capability?: string;
  modelId?: string;
  api?: ModelApi | null;
  baseUrl?: unknown;
  config?: OpenClawConfig;
  env?: Readonly<Record<string, string | undefined>>;
  requestTransportOverrides?: ProviderRouteOverridePresence;
  surface?: BundledProviderPolicySurface | null;
  routeIntent?: ProviderResolveModelRoutesContext["routeIntent"];
}): ProviderModelRouteResolution | null {
  const resolveRoutes = createProviderModelRoutesResolver(params);
  return resolveRoutes({
    modelId: params.modelId,
    observedRoutes:
      params.api != null || (params.baseUrl !== undefined && params.baseUrl !== null)
        ? [{ api: params.api, baseUrl: params.baseUrl }]
        : undefined,
  });
}
