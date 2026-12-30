import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { ProviderModelRouteAuthRequirement } from "../plugin-sdk/provider-model-types.js";
import { resolveInstalledManifestRegistryIndexFingerprint } from "../plugins/manifest-registry-installed.js";
import {
  createProviderModelRoutesResolver,
  resolveProviderModelPolicySurface,
} from "../plugins/provider-model-routes.js";
import { resolveDefaultAgentId } from "./agent-scope-config.js";
import { findModelInCatalog } from "./model-catalog-lookup.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import { resolveDefaultModelForAgent } from "./model-selection-config.js";
import {
  getPreparedModelFullCatalogAuth,
  hasSamePreparedModelCatalogAuth,
  preparedModelCatalogAuthIdentity,
  type PreparedModelCatalogAuth,
} from "./prepared-model-runtime-auth.js";
import type {
  PreparedModelCatalogSeedCandidate,
  PreparedModelRuntimeAgentFacts,
  PreparedModelRuntimeCatalogAccessParams,
} from "./prepared-model-runtime.catalog-contract.js";
import {
  filterNativeModelCatalogScopes,
  mergePreparedModelCatalogInventory,
  selectPreparedModelCatalogInventory,
} from "./prepared-model-runtime.catalog-publication.js";
import { preparedModelInventoryKeys } from "./prepared-model-runtime.facts.js";
import { fingerprintPreparedRuntimeFacts } from "./prepared-model-runtime.fingerprint.js";
import type {
  PreparedModelCatalogInventory,
  PreparedModelRuntimeOwner,
  PreparedModelRuntimePluginGeneration,
} from "./prepared-model-runtime.types.js";
import { resolveProviderModelRouteAuthRequirement } from "./provider-model-route-auth.js";

export function createCatalogInventoryPublisher(
  owner: Pick<PreparedModelRuntimeOwner, "catalogInventory">,
) {
  const acquiredProviderIds = new Set([
    ...(owner.catalogInventory?.acquiredProviderIds ?? []),
    ...(owner.catalogInventory?.providers.keys() ?? []),
  ]);
  return (inventory: PreparedModelCatalogInventory | undefined) => {
    if (!inventory) {
      return;
    }
    for (const provider of inventory.providers.keys()) {
      acquiredProviderIds.add(provider);
    }
    inventory.acquiredProviderIds = acquiredProviderIds;
    owner.catalogInventory = inventory;
  };
}

export function preparedProviderCatalogSource(
  facts: PreparedModelRuntimeAgentFacts,
  generation: PreparedModelRuntimePluginGeneration,
  provider: string,
  normalize: (provider: string) => string,
): string {
  const { config } = facts.input;
  const pluginIds = generation.pluginMetadataSnapshot.owners.providers.get(provider) ?? [];
  const providerEntries = <T>(entries: Record<string, T> | undefined) =>
    Object.fromEntries(Object.entries(entries ?? {}).filter(([id]) => normalize(id) === provider));
  return fingerprintPreparedRuntimeFacts({
    pluginPackages: generation.pluginMetadataSnapshot.index.plugins
      .filter(({ pluginId }) => pluginIds.includes(pluginId))
      .map(({ pluginId, packageVersion, installRecordHash }) => [
        pluginId,
        packageVersion,
        installRecordHash,
      ]),
    remoteCatalogSource: generation.remoteCatalog?.sourceUrl,
    remoteCatalogRevision: generation.remoteCatalog?.revision,
    models: { ...config.models, providers: providerEntries(config.models?.providers) },
    auth: {
      profiles: Object.fromEntries(
        Object.entries(config.auth?.profiles ?? {}).filter(
          ([, profile]) => normalize(profile.provider) === provider,
        ),
      ),
      order: providerEntries(config.auth?.order),
    },
    plugins: {
      ...config.plugins,
      allow: config.plugins?.allow?.filter((id) => pluginIds.includes(id)),
      deny: config.plugins?.deny?.filter((id) => pluginIds.includes(id)),
      entries: Object.fromEntries(pluginIds.map((id) => [id, config.plugins?.entries?.[id]])),
    },
    env: { config: config.env, runtime: facts.env },
  });
}

export function preparedProviderCatalogCredentials(
  source: Pick<PreparedModelCatalogAuth, "authStore" | "credentials">,
  provider: string,
  normalize: (provider: string) => string,
): string {
  return fingerprintPreparedRuntimeFacts({
    ...preparedModelCatalogAuthIdentity(source, (id) => normalize(id) === provider),
    order: Object.fromEntries(
      Object.entries(source.authStore.order ?? {}).filter(([id]) => normalize(id) === provider),
    ),
  });
}

type ProspectiveProviderSeedScore = Readonly<{
  usable: boolean;
  matchesRequestedModelWithCompatibleAuth: boolean;
  matchesRequestedModel: boolean;
  hasCompatibleAuthRoute: boolean;
  hasUsableRows: boolean;
  providerReady: boolean;
  hasAcceptedOrigin: boolean;
  usableRouteCount: number;
  isDefaultAgent: boolean;
}>;

function isUsableSeedCatalogEntry(entry: ModelCatalogEntry): boolean {
  return (
    !entry.nativeRuntime &&
    entry.contextCapacitySource !== "unaccepted-starter" &&
    entry.status !== "disabled"
  );
}

function seedCatalogRouteKey(entry: ModelCatalogEntry): string {
  return JSON.stringify([
    normalizeProviderId(entry.provider),
    entry.id,
    entry.api ?? "",
    entry.baseUrl ?? "",
  ]);
}

function resolveCandidateRequestedModelsByProvider(
  facts: PreparedModelRuntimeAgentFacts,
  metadataSnapshot: PreparedModelRuntimePluginGeneration["pluginMetadataSnapshot"],
  normalizeProvider: (provider: string) => string,
): Map<string, string[]> {
  const requested = new Map<string, Set<string>>();
  const add = (rawProvider: string | undefined, rawModelId: string | undefined) => {
    const provider = rawProvider ? normalizeProvider(rawProvider) : "";
    const modelId = rawModelId?.trim() ?? "";
    if (!provider || !modelId) {
      return;
    }
    let models = requested.get(provider);
    if (!models) {
      models = new Set<string>();
      requested.set(provider, models);
    }
    models.add(modelId);
  };
  for (const selection of facts.input.runtimePluginSelections ?? []) {
    add(selection.provider, selection.modelId);
  }
  if (requested.size === 0) {
    const configured = resolveDefaultModelForAgent({
      cfg: facts.input.config,
      agentId: facts.input.agentId,
      manifestPlugins: metadataSnapshot,
      allowPluginNormalization: false,
    });
    if (configured) {
      add(configured.provider, configured.model);
    }
  }
  return new Map([...requested].map(([provider, models]) => [provider, [...models]]));
}

function resolveCandidateProviderAuthRequirements(
  facts: PreparedModelRuntimeAgentFacts,
  provider: string,
  normalizeProvider: (provider: string) => string,
): Set<ProviderModelRouteAuthRequirement> {
  const requirements = new Set<ProviderModelRouteAuthRequirement>();
  for (const [credProvider, credential] of Object.entries(facts.credentials)) {
    if (normalizeProvider(credProvider) !== provider) {
      continue;
    }
    const requirement = resolveProviderModelRouteAuthRequirement(credential.type);
    if (requirement) {
      requirements.add(requirement);
    }
  }
  for (const profile of Object.values(facts.authStore.profiles)) {
    if (normalizeProvider(profile.provider) !== provider) {
      continue;
    }
    const requirement = resolveProviderModelRouteAuthRequirement(profile.type);
    if (requirement) {
      requirements.add(requirement);
    }
  }
  return requirements;
}

function scoreProspectiveProviderSeed(params: {
  candidate: PreparedModelCatalogSeedCandidate;
  provider: string;
  requestedModelIds: readonly string[];
  facts: PreparedModelRuntimeAgentFacts;
  metadataSnapshot: PreparedModelRuntimePluginGeneration["pluginMetadataSnapshot"];
  normalizeProvider: (provider: string) => string;
  defaultAgentId: string | undefined;
}): ProspectiveProviderSeedScore {
  const {
    candidate,
    provider,
    requestedModelIds,
    facts,
    metadataSnapshot,
    normalizeProvider,
    defaultAgentId,
  } = params;
  const catalog = candidate.inventory.catalog;
  const outcomes = (catalog.providerOutcomes ?? []).filter(
    (outcome) => normalizeProvider(outcome.provider) === provider,
  );
  const hasReadyOutcome = outcomes.some((outcome) => outcome.status === "ready");
  const hasFailedOutcome = outcomes.some((outcome) => outcome.status !== "ready");
  const hasAcceptedOrigin = (catalog.acceptedDiscoveryOrigins ?? []).some(
    (origin) => normalizeProvider(origin.provider) === provider,
  );
  const hasRefreshFailure =
    catalog.refreshFailures?.some(
      (failure) =>
        failure.provider !== undefined && normalizeProvider(failure.provider) === provider,
    ) ?? false;
  const isPending =
    catalog.pendingProviders?.some((pending) => normalizeProvider(pending) === provider) ?? false;
  const usableEntries = catalog.entries.filter(
    (entry) => normalizeProvider(entry.provider) === provider && isUsableSeedCatalogEntry(entry),
  );
  const usableVariants = catalog.routeVariants.filter(
    (entry) => normalizeProvider(entry.provider) === provider && isUsableSeedCatalogEntry(entry),
  );
  const usableRows = [...usableEntries, ...usableVariants];
  const hasUsableRows = usableRows.length > 0;
  const catalogAuthoritative = catalog.authoritative !== false;
  const providerReady =
    !hasFailedOutcome &&
    !hasRefreshFailure &&
    !isPending &&
    (hasReadyOutcome ||
      hasAcceptedOrigin ||
      (outcomes.length === 0 && catalogAuthoritative && hasUsableRows));

  const authRequirements = resolveCandidateProviderAuthRequirements(
    facts,
    provider,
    normalizeProvider,
  );
  const resolveRoutes =
    authRequirements.size > 0 && hasUsableRows
      ? createProviderModelRoutesResolver({
          provider,
          config: facts.input.config,
          env: facts.env,
          surface: resolveProviderModelPolicySurface(provider, metadataSnapshot),
        })
      : undefined;
  const isRouteAuthCompatible = (entry: ModelCatalogEntry): boolean => {
    if (!resolveRoutes || !entry.api) {
      return true;
    }
    const resolution = resolveRoutes({
      modelId: entry.id,
      observedRoutes: [{ api: entry.api, baseUrl: entry.baseUrl }],
    });
    if (!resolution || resolution.kind !== "routes") {
      return true;
    }
    const entryBaseUrl = entry.baseUrl?.replace(/\/+$/, "");
    const matched = resolution.routes.find(
      (route) =>
        route.api === entry.api &&
        (!entryBaseUrl || !route.baseUrl || route.baseUrl.replace(/\/+$/, "") === entryBaseUrl),
    );
    if (!matched?.authRequirement) {
      return true;
    }
    return authRequirements.has(matched.authRequirement);
  };

  const matchedModelRows =
    requestedModelIds.length > 0
      ? usableRows.filter((entry) =>
          requestedModelIds.some(
            (modelId) => findModelInCatalog([entry], provider, modelId) !== undefined,
          ),
        )
      : [];
  const matchesRequestedModel = matchedModelRows.length > 0;
  const matchesRequestedModelWithCompatibleAuth =
    matchesRequestedModel && matchedModelRows.some(isRouteAuthCompatible);
  const hasCompatibleAuthRoute = hasUsableRows && usableRows.some(isRouteAuthCompatible);
  const routePool = matchesRequestedModel ? matchedModelRows : usableRows;
  const usableRouteCount = new Set(routePool.map(seedCatalogRouteKey)).size;

  return {
    usable: hasUsableRows || providerReady || hasAcceptedOrigin,
    matchesRequestedModelWithCompatibleAuth,
    matchesRequestedModel,
    hasCompatibleAuthRoute,
    hasUsableRows,
    providerReady,
    hasAcceptedOrigin,
    usableRouteCount,
    isDefaultAgent: defaultAgentId !== undefined && candidate.agentId === defaultAgentId,
  };
}

function compareProspectiveProviderSeeds(
  left: { candidate: PreparedModelCatalogSeedCandidate; score: ProspectiveProviderSeedScore },
  right: { candidate: PreparedModelCatalogSeedCandidate; score: ProspectiveProviderSeedScore },
): number {
  return (
    Number(right.score.matchesRequestedModelWithCompatibleAuth) -
      Number(left.score.matchesRequestedModelWithCompatibleAuth) ||
    Number(right.score.matchesRequestedModel) - Number(left.score.matchesRequestedModel) ||
    Number(right.score.hasCompatibleAuthRoute) - Number(left.score.hasCompatibleAuthRoute) ||
    Number(right.score.hasUsableRows) - Number(left.score.hasUsableRows) ||
    Number(right.score.providerReady) - Number(left.score.providerReady) ||
    Number(right.score.hasAcceptedOrigin) - Number(left.score.hasAcceptedOrigin) ||
    right.score.usableRouteCount - left.score.usableRouteCount ||
    Number(right.score.isDefaultAgent) - Number(left.score.isDefaultAgent) ||
    (left.candidate.agentId ?? "").localeCompare(right.candidate.agentId ?? "")
  );
}

function prepareProspectiveProviderSlice(
  inventory: PreparedModelCatalogInventory,
  provider: string,
  normalizeProvider: (provider: string) => string,
): PreparedModelCatalogInventory {
  const sliced = selectPreparedModelCatalogInventory(
    inventory,
    (candidateProvider) => normalizeProvider(candidateProvider) === provider,
  );
  const refreshFailures = sliced.catalog.refreshFailures?.filter(
    (failure) => failure.provider !== undefined && normalizeProvider(failure.provider) === provider,
  );
  const pendingProviders = sliced.catalog.pendingProviders?.filter(
    (pending) => normalizeProvider(pending) === provider,
  );
  return {
    ...sliced,
    catalog: {
      ...sliced.catalog,
      entries: sliced.catalog.entries.filter((entry) => !entry.nativeRuntime),
      routeVariants: sliced.catalog.routeVariants.filter((entry) => !entry.nativeRuntime),
      refreshFailures: refreshFailures?.length ? refreshFailures : undefined,
      pendingProviders: pendingProviders?.length ? pendingProviders : undefined,
      nativeProviderOutcomes: undefined,
      nativeHostRows: undefined,
    },
  };
}

function prepareProspectiveSeededProviderCatalog(params: {
  accessParams: Omit<
    PreparedModelRuntimeCatalogAccessParams,
    "seedInventory" | "prospectiveSeedCandidates"
  >;
  normalizeProvider: (provider: string) => string;
  eligibleProviders: readonly string[];
  prospectiveSeeds: readonly PreparedModelCatalogSeedCandidate[];
  inventoryKey: string;
  attemptKey: string;
  nativeSource: string;
  pluginFingerprint: string;
}) {
  const {
    accessParams,
    normalizeProvider,
    eligibleProviders,
    prospectiveSeeds,
    inventoryKey,
    attemptKey,
    nativeSource,
    pluginFingerprint,
  } = params;
  const facts = accessParams.agentFacts;
  const compatiblePluginSeeds = prospectiveSeeds.filter(
    (candidate) => candidate.inventory.pluginFingerprint === pluginFingerprint,
  );
  const allProviders = new Set<string>(eligibleProviders);
  for (const candidate of compatiblePluginSeeds) {
    for (const provider of candidate.inventory.providers.keys()) {
      allProviders.add(provider);
    }
  }
  const providerSources = new Map(
    [...allProviders].map((provider) => [
      provider,
      preparedProviderCatalogSource(
        facts,
        accessParams.pluginGeneration,
        provider,
        normalizeProvider,
      ),
    ]),
  );
  let defaultAgentId: string | undefined;
  if (!facts.input.inheritedAuthDir && compatiblePluginSeeds.length > 1) {
    try {
      defaultAgentId = resolveDefaultAgentId(facts.input.config);
    } catch {
      defaultAgentId = undefined;
    }
  }
  const requestedModelsByProvider = resolveCandidateRequestedModelsByProvider(
    facts,
    accessParams.pluginGeneration.pluginMetadataSnapshot,
    normalizeProvider,
  );

  let retainedInventory: PreparedModelCatalogInventory | undefined;
  const retainedOAuthRefreshProviders = new Set<string>();
  for (const [provider, expectedSource] of providerSources) {
    const matching = compatiblePluginSeeds.filter((candidate) => {
      if (candidate.inventory.providers.get(provider)?.source !== expectedSource) {
        return false;
      }
      const seedAuth = getPreparedModelFullCatalogAuth(candidate.inventory.catalog);
      return hasSamePreparedModelCatalogAuth(
        seedAuth,
        facts,
        (id) => normalizeProvider(id) === provider,
      );
    });
    if (matching.length === 0) {
      continue;
    }
    const requestedModelIds = requestedModelsByProvider.get(provider) ?? [];
    const ranked = matching
      .map((candidate) => ({
        candidate,
        score: scoreProspectiveProviderSeed({
          candidate,
          provider,
          requestedModelIds,
          facts,
          metadataSnapshot: accessParams.pluginGeneration.pluginMetadataSnapshot,
          normalizeProvider,
          defaultAgentId,
        }),
      }))
      .filter(({ score }) => score.usable)
      .toSorted(compareProspectiveProviderSeeds);
    const winner = ranked[0]?.candidate;
    if (!winner) {
      continue;
    }
    const slice = prepareProspectiveProviderSlice(winner.inventory, provider, normalizeProvider);
    const merged = mergePreparedModelCatalogInventory(
      retainedInventory,
      slice,
      new Set([provider]),
      normalizeProvider,
    );
    const mergedOutcomes = merged.catalog.providerOutcomes ?? [];
    if (mergedOutcomes.length === 0) {
      merged.catalog.authoritative =
        retainedInventory?.catalog.authoritative !== false && slice.catalog.authoritative !== false;
    }
    retainedInventory = merged;
    const winnerAuth = getPreparedModelFullCatalogAuth(winner.inventory.catalog);
    for (const refreshProvider of winnerAuth?.oauthRefreshProviders ?? []) {
      if (normalizeProvider(refreshProvider) === provider) {
        retainedOAuthRefreshProviders.add(refreshProvider);
      }
    }
  }

  return {
    retainedInventory: retainedInventory
      ? {
          ...retainedInventory,
          key: inventoryKey,
          nativeSource,
          pluginFingerprint,
          acquiredProviderIds: new Set(retainedInventory.providers.keys()),
        }
      : undefined,
    retainedOAuthRefreshProviders:
      retainedOAuthRefreshProviders.size > 0 ? [...retainedOAuthRefreshProviders] : undefined,
    providerSources,
    unretainedProviders: [] as string[],
    inventoryKey,
    attemptKey,
    nativeSource,
    pluginFingerprint,
  };
}

export function prepareRetainedProviderCatalog(
  params: Omit<
    PreparedModelRuntimeCatalogAccessParams,
    "seedInventory" | "prospectiveSeedCandidates"
  >,
  normalizeProvider: (provider: string) => string,
  eligibleProviders: readonly string[],
  seed?: PreparedModelCatalogInventory,
  prospectiveSeeds?: readonly PreparedModelCatalogSeedCandidate[],
) {
  const facts = params.agentFacts;
  const { inventoryKey, attemptKey } = preparedModelInventoryKeys(facts.input);
  const nativeSource = fingerprintPreparedRuntimeFacts({
    runtimePluginSelections: facts.input.runtimePluginSelections,
    config: params.nativeConfigFingerprint,
    configuredModelRefs: facts.configuredModelRefs,
  });
  const pluginFingerprint = resolveInstalledManifestRegistryIndexFingerprint(
    params.pluginGeneration.pluginMetadataSnapshot.index,
  );
  if (!params.inventoryOwner.catalogInventory && !seed && prospectiveSeeds?.length) {
    return prepareProspectiveSeededProviderCatalog({
      accessParams: params,
      normalizeProvider,
      eligibleProviders,
      prospectiveSeeds,
      inventoryKey,
      attemptKey,
      nativeSource,
      pluginFingerprint,
    });
  }
  const inventory =
    params.inventoryOwner.catalogInventory ??
    (seed?.pluginFingerprint === pluginFingerprint ? seed : undefined);
  const providerSources = new Map(
    [...new Set([...eligibleProviders, ...(inventory?.providers.keys() ?? [])])].map((provider) => [
      provider,
      preparedProviderCatalogSource(facts, params.pluginGeneration, provider, normalizeProvider),
    ]),
  );
  const previousAuth = inventory && getPreparedModelFullCatalogAuth(inventory.catalog);
  const keptProviders = new Set(
    [...providerSources.keys()].filter(
      (provider) =>
        inventory?.providers.get(provider)?.source === providerSources.get(provider) &&
        hasSamePreparedModelCatalogAuth(
          previousAuth,
          facts,
          (id) => normalizeProvider(id) === provider,
        ),
    ),
  );
  const provenProviders =
    inventory?.pluginFingerprint === pluginFingerprint ? keptProviders : new Set<string>();
  const sameInventory =
    params.retainNativeInventory &&
    inventory?.key === inventoryKey &&
    inventory.pluginFingerprint === pluginFingerprint &&
    provenProviders.size === inventory.providers.size &&
    hasSamePreparedModelCatalogAuth(previousAuth, facts);
  const retainedInventory: PreparedModelCatalogInventory | undefined = sameInventory
    ? { ...inventory, nativeSource, catalog: { ...inventory.catalog } }
    : inventory && keptProviders.size
      ? {
          ...selectPreparedModelCatalogInventory(inventory, (provider) =>
            keptProviders.has(normalizeProvider(provider)),
          ),
          nativeSource,
        }
      : undefined;
  if (retainedInventory) {
    retainedInventory.providers = new Map(
      [...retainedInventory.providers].map(([provider, providerFacts]) => [
        provider,
        provenProviders.has(provider) ? providerFacts : { ...providerFacts, provisional: true },
      ]),
    );
  }
  if (retainedInventory && !sameInventory) {
    const identifiedNativeProviders = new Set(
      inventory?.nativeSource === nativeSource
        ? Object.entries(facts.credentials).flatMap(([provider, credential]) =>
            credential.type === "api_key" && credential.nativeAuth
              ? []
              : [normalizeProvider(provider)],
          )
        : [],
    );
    const includesNativeProvider = (provider: string) =>
      identifiedNativeProviders.has(normalizeProvider(provider));
    const retain = (entry: ModelCatalogSnapshot["entries"][number]) =>
      !entry.nativeRuntime || includesNativeProvider(entry.provider);
    retainedInventory.catalog.entries = retainedInventory.catalog.entries.filter(retain);
    retainedInventory.catalog.routeVariants =
      retainedInventory.catalog.routeVariants.filter(retain);
    retainedInventory.catalog.nativeProviderOutcomes = filterNativeModelCatalogScopes(
      retainedInventory.catalog.nativeProviderOutcomes,
      includesNativeProvider,
    );
    retainedInventory.catalog.nativeHostRows = undefined;
  }
  const unretainedProviders = [...(inventory?.providers.keys() ?? [])].filter(
    (provider) => !provenProviders.has(provider),
  );
  return {
    retainedInventory,
    retainedOAuthRefreshProviders: previousAuth?.oauthRefreshProviders?.filter((provider) =>
      provenProviders.has(normalizeProvider(provider)),
    ),
    providerSources,
    unretainedProviders,
    inventoryKey,
    attemptKey,
    nativeSource,
    pluginFingerprint,
  };
}

export function listChangedPreparedCatalogProviders(
  facts: PreparedModelRuntimeAgentFacts,
  normalizeProvider: (provider: string) => string,
  providerSources: ReadonlyMap<string, string>,
  unretainedProviders: readonly string[],
  inventory: PreparedModelCatalogInventory | undefined,
  candidates: readonly string[] = [
    ...Object.keys(facts.credentials),
    ...unretainedProviders.filter(
      (provider) =>
        !inventory?.providers.has(provider) || inventory.providers.get(provider)?.provisional,
    ),
  ],
): string[] {
  return [...new Set(candidates.map(normalizeProvider))].filter(
    (provider) =>
      inventory?.providers.get(provider)?.provisional === true ||
      inventory?.providers.get(provider)?.source !== providerSources.get(provider) ||
      inventory?.providers.get(provider)?.credentials !==
        preparedProviderCatalogCredentials(facts, provider, normalizeProvider),
  );
}
