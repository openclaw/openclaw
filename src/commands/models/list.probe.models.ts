import { normalizeMediaProviderId } from "../../../packages/media-understanding-common/src/provider-id.js";
import { resolveNativeModelPrimary } from "../../agents/agent-scope-config.js";
import { resolveAgentDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import type { AuthProfileCredential, AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resolveProviderModelAuthPolicy } from "../../agents/model-auth-policy.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { modelTransportRoutesPhysicallyMatch } from "../../agents/model-compat-catalog.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { modelKey } from "../../agents/model-ref-shared.js";
import {
  buildModelAliasIndex,
  resolveConfiguredModelFallbacks,
  resolveConfiguredModelRef,
  resolveModelRefFromString,
} from "../../agents/model-selection-resolve.js";
import { normalizeProviderId, parseModelRef } from "../../agents/model-selection.js";
import {
  type LoadPreparedModelCatalogParams,
  readPreparedModelCatalog,
} from "../../agents/prepared-model-catalog.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import { readUtilityModelSetting } from "../../agents/utility-model-setting.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveEffectiveMediaEntryCapabilities } from "../../media-understanding/entry-capabilities.js";
import type { MediaUnderstandingCapabilityRegistry } from "../../media-understanding/types.js";
import {
  createProviderModelRoutesResolver,
  resolveProviderModelPolicySurface,
} from "../../plugins/provider-model-routes.js";
import { DEFAULT_PROVIDER } from "./shared.js";

export function buildProbeCandidateMap(modelCandidates: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of modelCandidates) {
    const parsed = parseModelRef(raw ?? "", DEFAULT_PROVIDER);
    if (parsed && !map.has(parsed.provider)) {
      map.set(parsed.provider, parsed.model);
    }
  }
  return map;
}

export function configuredProbeModelRefs(cfg: OpenClawConfig, agentId: string): string[] {
  const selection = {
    cfg,
    agentId,
    defaultProvider: DEFAULT_PROVIDER,
    allowPluginNormalization: false,
  };
  const aliasIndex = buildModelAliasIndex(selection);
  const rawPrimary = resolveNativeModelPrimary(cfg, agentId);
  const primary = rawPrimary ? resolveConfiguredModelRef(selection) : undefined;
  const primaryProfile = splitTrailingAuthProfile(rawPrimary ?? "").profile;
  const utility = readUtilityModelSetting(cfg, agentId);
  const candidates = [
    ...resolveConfiguredModelFallbacks(selection),
    ...(utility.kind === "explicit" ? [utility.modelRef] : []),
    ...(utility.kind !== "disabled" ? utility.fallbacks : []),
  ].flatMap((raw) => {
    const resolved = resolveModelRefFromString({ ...selection, raw, aliasIndex });
    const { profile } = splitTrailingAuthProfile(raw);
    return resolved
      ? [`${modelKey(resolved.ref.provider, resolved.ref.model)}${profile ? `@${profile}` : ""}`]
      : [];
  });
  return primary
    ? [
        `${modelKey(primary.provider, primary.model)}${primaryProfile ? `@${primaryProfile}` : ""}`,
        ...candidates,
      ]
    : candidates;
}

export async function isAudioOnlyProbeProfile(params: {
  cfg: OpenClawConfig;
  provider: string;
  profileId: string;
  profile: AuthProfileCredential | undefined;
  configBound: boolean;
  providerRegistry: MediaUnderstandingCapabilityRegistry;
  model?: string;
  modelRoute?: Pick<ModelCatalogEntry, "api" | "baseUrl">;
  modelCandidates: string[];
  workspaceDir?: string;
}): Promise<boolean> {
  const { cfg, provider, profileId, profile, modelCandidates } = params;
  if ((profile?.type !== "api_key" && profile?.type !== "token") || params.configBound) {
    return false;
  }
  if (
    modelCandidates.some((raw) => {
      const split = splitTrailingAuthProfile(raw);
      const ref = parseModelRef(split.model, DEFAULT_PROVIDER);
      return (
        split.profile === profileId && ref?.provider === provider && ref.model === params.model
      );
    })
  ) {
    return false;
  }
  const bindings = (cfg.tools?.media?.models ?? []).filter(
    (entry) =>
      (entry.type ?? (entry.command ? "cli" : "provider")) === "provider" &&
      entry.profile?.trim() === profileId &&
      resolveProviderIdForAuth(entry.provider ?? "", { config: cfg }) ===
        resolveProviderIdForAuth(provider, { config: cfg }),
  );
  if (
    !bindings.length ||
    bindings.some((entry) => {
      const capabilities = resolveEffectiveMediaEntryCapabilities({
        entry,
        providerRegistry: params.providerRegistry,
      });
      return capabilities?.length !== 1 || capabilities[0] !== "audio";
    })
  ) {
    return false;
  }
  const surface = resolveProviderModelPolicySurface(provider);
  const resolveRoutes = createProviderModelRoutesResolver({ provider, config: cfg, surface });
  let resolution = resolveRoutes({ modelId: params.model });
  let observedRoutes: Pick<ModelCatalogEntry, "api" | "baseUrl">[] = [];
  if (!surface?.resolveModelRoutes || resolution?.kind === "indeterminate") {
    if (params.modelRoute) {
      observedRoutes = [{ api: params.modelRoute.api, baseUrl: params.modelRoute.baseUrl }];
    } else if (!params.model && !surface?.resolveModelRoutes) {
      const [
        { prepareImplicitProviderStaticCatalog },
        { resolvePreparedProviderStaticConfigs },
        { resolvePluginMetadataSnapshot },
      ] = await Promise.all([
        import("../../agents/models-config.providers.implicit.js"),
        import("../../plugins/provider-discovery.js"),
        import("../../plugins/plugin-metadata-snapshot.js"),
      ]);
      const configs = resolvePreparedProviderStaticConfigs(
        await prepareImplicitProviderStaticCatalog({
          config: cfg,
          workspaceDir: params.workspaceDir,
          pluginMetadataSnapshot: resolvePluginMetadataSnapshot({
            config: cfg,
            workspaceDir: params.workspaceDir,
          }),
          providerDiscoveryProviderIds: [provider],
          staticCatalogProviderIds: [provider],
        }),
      );
      const route =
        configs[provider] ?? configs[resolveProviderIdForAuth(provider, { config: cfg })];
      if (route) {
        observedRoutes = [{ api: route.api, baseUrl: route.baseUrl }];
      }
    } else {
      const { loadManifestModelCatalog, overlayConfiguredModelCatalog } =
        await import("../../agents/model-catalog.js");
      observedRoutes = overlayConfiguredModelCatalog({
        catalog: loadManifestModelCatalog({ config: cfg, workspaceDir: params.workspaceDir }),
        config: cfg,
        workspaceDir: params.workspaceDir,
      })
        .filter(
          (row) =>
            normalizeProviderId(row.provider) === provider &&
            row.inference?.chat !== false &&
            (!params.model || surface?.resolveModelRoutes !== undefined || row.id === params.model),
        )
        .map(({ api, baseUrl }) => ({ api, baseUrl }));
    }
    resolution = resolveRoutes({ modelId: params.model, observedRoutes });
  }
  const routes =
    resolution?.kind === "routes"
      ? resolution.routes.filter((route) => {
          const policy = resolveProviderModelAuthPolicy({
            provider,
            mode: profile.type,
            api: route.api,
            baseUrl: route.baseUrl,
          });
          return policy.compatible && route.authRequirement === policy.authRequirement;
        })
      : !surface?.resolveModelRoutes
        ? observedRoutes.filter((route) => {
            const policy = resolveProviderModelAuthPolicy({
              provider,
              mode: profile.type,
              ...route,
            });
            return policy.compatible && policy.authRequirement !== null;
          })
        : [];
  if (!routes.length || routes.some((route) => !route.baseUrl || !URL.parse(route.baseUrl))) {
    return false;
  }
  const { resolveProviderRequestEndpoint } =
    await import("../../media-understanding/provider-execution.js");
  return bindings.every((entry) => {
    const { baseUrl } = resolveProviderRequestEndpoint({
      cfg,
      entry,
      config: cfg.tools?.media?.audio,
      providerId: normalizeMediaProviderId(entry.provider ?? ""),
    });
    return Boolean(
      baseUrl?.trim() &&
      URL.parse(baseUrl) &&
      routes.every((route) => !modelTransportRoutesPhysicallyMatch(route, { baseUrl })),
    );
  });
}

export async function loadProbeModelCatalog(
  scope: Pick<LoadPreparedModelCatalogParams, "config" | "agentId" | "agentDir" | "workspaceDir">,
  providerIds: string[],
  store: AuthProfileStore,
  excludedProfiles: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<ModelCatalogEntry[]> {
  const ordinary = providerIds.filter(
    (provider) => !excludedProfiles.has(normalizeProviderId(provider)),
  );
  const catalog = ordinary.length
    ? await readPreparedModelCatalog({
        ...scope,
        readOnly: true,
        scopedLiveProviderDiscovery: true,
        providerDiscoveryProviderIds: ordinary,
      })
    : [];
  const scoped = providerIds
    .map(normalizeProviderId)
    .filter((provider) => excludedProfiles.has(provider));
  if (!scoped.length) {
    return catalog;
  }
  const ordinaryProviders = new Set(ordinary.map(normalizeProviderId));
  const entries = catalog.filter((row) => ordinaryProviders.has(normalizeProviderId(row.provider)));
  const config = scope.config ?? {};
  const [
    { cloneAuthProfileStore },
    { resolveAuthProfileOrderWithMetadata },
    { createProviderAuthResolver },
    { planOpenClawModelsJsonSourceWithInput },
    { discoverModelsFromCapturedSources },
    { AuthStorage },
    { modelCatalogRowToEntry },
    { resolvePluginMetadataSnapshot },
    { isModelInCredentialListing },
  ] = await Promise.all([
    import("../../agents/auth-profiles/clone.js"),
    import("../../agents/auth-profiles/order.js"),
    import("../../agents/models-config.providers.secrets.js"),
    import("../../agents/models-config.core.js"),
    import("../../agents/agent-model-discovery.js"),
    import("../../agents/sessions/auth-storage.core.js"),
    import("../../agents/model-catalog-entry.js"),
    import("../../plugins/plugin-metadata-snapshot.js"),
    import("../../plugins/provider-catalog-outcome.js"),
  ]);
  const pluginMetadataSnapshot = resolvePluginMetadataSnapshot({
    config,
    workspaceDir: scope.workspaceDir,
  });
  for (const provider of scoped) {
    const authStore = cloneAuthProfileStore(store);
    const authProvider = resolveProviderIdForAuth(provider, { config, env: process.env });
    const order = resolveAuthProfileOrderWithMetadata({
      cfg: config,
      store,
      provider,
      authAliasLookupParams: { config, env: process.env },
      cooldownScope: "all-models",
      readinessMode: "read-only",
    });
    if (order.hasExplicitOrder) {
      authStore.order = {
        ...authStore.order,
        [authProvider]: order.profileIds.filter(
          (profileId) => !excludedProfiles.get(provider)?.has(profileId),
        ),
      };
    }
    for (const profileId of excludedProfiles.get(provider) ?? []) {
      delete authStore.profiles[profileId];
    }
    const auth = createProviderAuthResolver(
      process.env,
      authStore,
      config,
      undefined,
      scope.workspaceDir,
    )(provider);
    if (auth.mode === "none") {
      continue;
    }
    const outcomes: import("../../plugins/provider-catalog-outcome.js").ProviderCatalogOutcome[] =
      [];
    const source = await planOpenClawModelsJsonSourceWithInput(
      config,
      scope.agentDir ?? resolveAgentDir(config, scope.agentId ?? resolveDefaultAgentId(config)),
      {
        workspaceDir: scope.workspaceDir,
        pluginMetadataSnapshot,
        authStore,
        providerDiscoveryProviderIds: [provider],
        onProviderCatalogOutcome: (outcome) => outcomes.push(outcome),
      },
    );
    const providerOutcomes = outcomes.filter(
      (outcome) => normalizeProviderId(outcome.provider) === provider,
    );
    const accountOutcomes = providerOutcomes.filter(
      (outcome) =>
        outcome.status === "ready" &&
        (!outcome.profileId || !excludedProfiles.get(provider)?.has(outcome.profileId)),
    );
    if (providerOutcomes.length && !accountOutcomes.length) {
      continue;
    }
    const authStorage = AuthStorage.inMemory();
    const key = auth.discoveryApiKey ?? auth.apiKey;
    if (key) {
      authStorage.setRuntimeApiKey(provider, key);
    }
    const registry = discoverModelsFromCapturedSources(authStorage, {
      config,
      workspaceDir: scope.workspaceDir,
      pluginMetadataSnapshot,
      modelsJsonContents: source.modelsJsonContents,
      pluginCatalogs: source.pluginCatalogs,
      staticProviderConfigs: {},
    });
    entries.push(
      ...registry
        .getAll()
        .map(modelCatalogRowToEntry)
        .filter(
          (row) =>
            normalizeProviderId(row.provider) === provider &&
            row.inference?.chat !== false &&
            (!providerOutcomes.length ||
              accountOutcomes.some(
                (outcome) =>
                  (!outcome.listedModelIds && !outcome.modelIdCatalog) ||
                  isModelInCredentialListing([outcome], {
                    provider,
                    profileId: outcome.profileId,
                    modelId: row.id,
                  }),
              )),
        ),
    );
  }
  return entries;
}

function probePriority(provider: string, modelId: string): number {
  const id = modelId.trim().toLowerCase();
  if (provider !== "anthropic") {
    return 50;
  }
  if (/^claude-haiku-4-5-\d{8}$/.test(id)) {
    return 0;
  }
  if (id === "claude-haiku-4-5") {
    return 1;
  }
  if (id === "claude-sonnet-5" || id.startsWith("claude-sonnet-5-")) {
    return 2;
  }
  if (id === "claude-sonnet-4-6" || id.startsWith("claude-sonnet-4-6-")) {
    return 3;
  }
  if (id.startsWith("claude-sonnet-4-")) {
    return 4;
  }
  if (id.startsWith("claude-3-")) {
    return 100;
  }
  return 50;
}

export function selectProbeModel(params: {
  provider: string;
  candidates: ReadonlyMap<string, string>;
  catalog: Array<Pick<ModelCatalogEntry, "provider" | "id" | "status">>;
  config?: OpenClawConfig;
  profile?: AuthProfileCredential;
}): { provider: string; model: string } | null {
  const { provider, candidates, catalog, profile } = params;
  const direct = candidates.get(provider);
  if (direct) {
    return { provider, model: direct };
  }
  const resolveRoutes = profile
    ? createProviderModelRoutesResolver({ provider, config: params.config })
    : undefined;
  const authRequirement = profile
    ? resolveProviderModelAuthPolicy({
        provider,
        mode: profile.type,
        authFlow: profile.type === "oauth" ? profile.authFlow : undefined,
      }).authRequirement
    : undefined;
  const fromCatalog = catalog
    .filter(
      (entry) =>
        normalizeProviderId(entry.provider) === provider &&
        entry.status !== "deprecated" &&
        entry.status !== "disabled",
    )
    .filter((entry) => {
      if (!resolveRoutes) {
        return true;
      }
      const resolution = resolveRoutes({ modelId: entry.id });
      return (
        resolution?.kind !== "routes" ||
        resolution.routes.some((route) => route.authRequirement === authRequirement)
      );
    })
    .toSorted((a, b) => probePriority(provider, a.id) - probePriority(provider, b.id))[0];
  return fromCatalog ? { provider, model: fromCatalog.id } : null;
}
