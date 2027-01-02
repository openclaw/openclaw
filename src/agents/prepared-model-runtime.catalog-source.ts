import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { Model } from "../llm/types.js";
import type { ProviderModelRouteCandidate } from "../plugin-sdk/provider-model-types.js";
import { resolveInstalledManifestRegistryIndexFingerprint } from "../plugins/manifest-registry-installed.js";
import { resolveDefaultAgentId, resolveNativeModelPrimary } from "./agent-scope-config.js";
import { createModelAuthAvailabilityResolver } from "./model-auth-availability.js";
import { createAccountCatalogOutcomes } from "./model-catalog-account-outcomes.js";
import { findModelInCatalog } from "./model-catalog-lookup.js";
import { listModelCatalogObservedRoutes } from "./model-catalog-view.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import { normalizeCatalogRouteBaseUrl } from "./model-compat-catalog.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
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
import { modelMatchesProviderModelRoute } from "./provider-model-route.js";

let nextPreparedModelCatalogDiscoverySequence = 0;

export function allocatePreparedModelCatalogDiscoverySequence(): number {
  nextPreparedModelCatalogDiscoverySequence += 1;
  return nextPreparedModelCatalogDiscoverySequence;
}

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
  canRefreshInBackground: (id: string) => boolean,
): string {
  const { config } = facts.input;
  const remote = canRefreshInBackground(provider) ? generation.remoteCatalog : undefined;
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
    remoteCatalogSource: remote?.sourceUrl,
    remoteCatalogRevision: remote?.revision,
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

type CandidateRequestedTarget = Readonly<{
  modelId: string;
  pinnedProfileId?: string;
  isPrimary: boolean;
}>;

type ConfirmedProviderListing = Readonly<{
  candidate: PreparedModelCatalogSeedCandidate;
  acceptedDiscoverySequence: number;
  profileId?: string;
  baseUrl?: string;
  apis: ReadonlySet<string>;
  listedIds: ReadonlySet<string>;
}>;

type ProspectiveProviderSeedScore = Readonly<{
  usable: boolean;
  canServePrimaryModel: boolean;
  matchesPrimaryModel: boolean;
  canServeRequestedModel: boolean;
  matchesRequestedModel: boolean;
  providerReady: boolean;
  hasUsableRows: boolean;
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

function isSeedProviderReady(
  catalog: ModelCatalogSnapshot,
  provider: string,
  normalizeProvider: (provider: string) => string,
  hasUsableRows: boolean,
): boolean {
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
  const catalogAuthoritative = catalog.authoritative !== false;
  return (
    !hasFailedOutcome &&
    !hasRefreshFailure &&
    !isPending &&
    (hasReadyOutcome ||
      hasAcceptedOrigin ||
      (outcomes.length === 0 && catalogAuthoritative && hasUsableRows))
  );
}

function collectSeedProviderRows(
  catalog: ModelCatalogSnapshot,
  provider: string,
  normalizeProvider: (provider: string) => string,
): ModelCatalogEntry[] {
  return [
    ...catalog.entries.filter(
      (entry) => normalizeProvider(entry.provider) === provider && isUsableSeedCatalogEntry(entry),
    ),
    ...catalog.routeVariants.filter(
      (entry) => normalizeProvider(entry.provider) === provider && isUsableSeedCatalogEntry(entry),
    ),
  ];
}

function collectConfirmedProviderListings(
  candidates: readonly PreparedModelCatalogSeedCandidate[],
  provider: string,
  normalizeProvider: (provider: string) => string,
): ConfirmedProviderListing[] {
  const listings: ConfirmedProviderListing[] = [];
  for (const candidate of candidates) {
    const acceptedDiscoverySequence =
      candidate.inventory.providers.get(provider)?.acceptedDiscoverySequence;
    if (acceptedDiscoverySequence === undefined) {
      continue;
    }
    const catalog = candidate.inventory.catalog;
    const usableRows = collectSeedProviderRows(catalog, provider, normalizeProvider);
    const rowApis = usableRows.flatMap((entry) => (entry.api ? [entry.api] : []));
    const acceptedOrigins = candidate.inventory.discoveryOrigins.filter(
      (origin) => normalizeProvider(origin.provider) === provider,
    );
    for (const outcome of catalog.providerOutcomes ?? []) {
      if (
        normalizeProvider(outcome.provider) !== provider ||
        outcome.listedModelIds === undefined
      ) {
        continue;
      }
      if (
        outcome.status !== "ready" &&
        !acceptedOrigins.some((origin) => origin.profileId === outcome.profileId)
      ) {
        continue;
      }
      const listedIds = new Set<string>();
      for (const id of outcome.listedModelIds) {
        listedIds.add(id.trim().toLowerCase());
      }
      const apis = new Set<string>(rowApis);
      if (outcome.modelAudioInput?.api) {
        apis.add(outcome.modelAudioInput.api);
      }
      const rawBaseUrl = outcome.modelAudioInput?.baseUrl;
      const baseUrl = rawBaseUrl ? normalizeCatalogRouteBaseUrl(rawBaseUrl) : undefined;
      listings.push({
        candidate,
        acceptedDiscoverySequence,
        profileId: outcome.profileId,
        baseUrl,
        apis,
        listedIds,
      });
    }
  }
  return listings;
}

function candidateHasDiscoveryProfile(
  inventory: PreparedModelCatalogInventory,
  provider: string,
  normalizeProvider: (provider: string) => string,
  profileId: string | undefined,
): boolean {
  const outcomes = (inventory.catalog.providerOutcomes ?? []).filter(
    (outcome) => normalizeProvider(outcome.provider) === provider,
  );
  const origins = inventory.discoveryOrigins.filter(
    (origin) => normalizeProvider(origin.provider) === provider,
  );
  const profileIds = new Set<string | undefined>([
    ...outcomes.map((outcome) => outcome.profileId),
    ...origins.map((origin) => origin.profileId),
  ]);
  if (profileIds.size === 0) {
    return profileId === undefined;
  }
  return profileIds.has(profileId);
}

function isRowConfirmedWithdrawn(params: {
  entry: Pick<ModelCatalogEntry, "id" | "api" | "baseUrl">;
  inventory: PreparedModelCatalogInventory;
  provider: string;
  normalizeProvider: (provider: string) => string;
  supersedingListings: readonly ConfirmedProviderListing[];
}): boolean {
  const { entry, inventory, provider, normalizeProvider, supersedingListings } = params;
  const entryId = entry.id.trim().toLowerCase();
  const entryBaseUrl = entry.baseUrl ? normalizeCatalogRouteBaseUrl(entry.baseUrl) : undefined;
  const transport = entry.api;
  return supersedingListings.some((listing) => {
    if (!candidateHasDiscoveryProfile(inventory, provider, normalizeProvider, listing.profileId)) {
      return false;
    }
    if (listing.baseUrl && entryBaseUrl && listing.baseUrl !== entryBaseUrl) {
      return false;
    }
    if (transport && listing.apis.size > 0 && !listing.apis.has(transport)) {
      return false;
    }
    return !listing.listedIds.has(entryId);
  });
}

function resolveCandidateRequestedTargets(
  facts: PreparedModelRuntimeAgentFacts,
  metadataSnapshot: PreparedModelRuntimePluginGeneration["pluginMetadataSnapshot"],
  normalizeProvider: (provider: string) => string,
): Map<string, CandidateRequestedTarget[]> {
  const requested = new Map<string, CandidateRequestedTarget[]>();
  const configuredPrimaryRaw = facts.input.agentId
    ? (resolveNativeModelPrimary(facts.input.config, facts.input.agentId) ?? "")
    : "";
  const configuredProfileId = splitTrailingAuthProfile(configuredPrimaryRaw).profile;
  const configuredPrimary = resolveDefaultModelForAgent({
    cfg: facts.input.config,
    agentId: facts.input.agentId,
    manifestPlugins: metadataSnapshot,
    allowPluginNormalization: false,
  });
  const primaryProvider = configuredPrimary
    ? normalizeProvider(configuredPrimary.provider)
    : undefined;
  const primaryModel = configuredPrimary?.model.trim();
  const rawSelections = facts.input.runtimePluginSelections ?? [];
  const uniqueSelectionKeys = new Set(
    rawSelections
      .map((selection) => {
        const provider = selection.provider ? normalizeProvider(selection.provider) : "";
        const modelId = splitTrailingAuthProfile(selection.modelId?.trim() ?? "").model.trim();
        return provider && modelId ? `${provider}\0${modelId}` : "";
      })
      .filter(Boolean),
  );
  const singleExplicitSelection = uniqueSelectionKeys.size === 1;
  const add = (
    rawProvider: string | undefined,
    rawModelId: string | undefined,
    explicitPin?: string,
    forcePrimary = false,
  ) => {
    const provider = rawProvider ? normalizeProvider(rawProvider) : "";
    const parsed = splitTrailingAuthProfile(rawModelId?.trim() ?? "");
    const modelId = parsed.model.trim();
    if (!provider || !modelId) {
      return;
    }
    const matchesConfiguredPrimary =
      primaryProvider !== undefined &&
      primaryModel !== undefined &&
      provider === primaryProvider &&
      modelId === primaryModel;
    const isPrimary = forcePrimary || singleExplicitSelection || matchesConfiguredPrimary;
    const pinnedProfileId =
      explicitPin ?? parsed.profile ?? (matchesConfiguredPrimary ? configuredProfileId : undefined);
    const list = requested.get(provider) ?? [];
    const existingIndex = list.findIndex(
      (existing) => existing.modelId === modelId && existing.pinnedProfileId === pinnedProfileId,
    );
    if (existingIndex === -1) {
      list.push({ modelId, ...(pinnedProfileId ? { pinnedProfileId } : {}), isPrimary });
    } else if (isPrimary && !list[existingIndex]!.isPrimary) {
      list[existingIndex] = { ...list[existingIndex]!, isPrimary: true };
    }
    requested.set(provider, list);
  };
  for (const selection of rawSelections) {
    add(selection.provider, selection.modelId);
  }
  if (requested.size === 0 && configuredPrimary) {
    add(configuredPrimary.provider, configuredPrimary.model, configuredProfileId, true);
  }
  return requested;
}

function buildPreparedRuntimeFallbackAuthModes(
  facts: PreparedModelRuntimeAgentFacts,
  normalizeProvider: (provider: string) => string,
): Record<string, "api_key" | "oauth" | "token"> {
  const profileProviders = new Set(
    Object.values(facts.authStore.profiles).map((profile) => normalizeProvider(profile.provider)),
  );
  const modes: Record<string, "api_key" | "oauth" | "token"> = {};
  for (const [rawProvider, credential] of Object.entries(facts.credentials)) {
    const key = normalizeProvider(rawProvider);
    if (profileProviders.has(key)) {
      continue;
    }
    if (credential.type === "api_key") {
      modes[key] = "api_key";
    } else if (credential.type === "oauth" || credential.type === "token") {
      modes[key] = credential.type;
    }
  }
  return modes;
}

function observedRowMatchesRoute(
  provider: string,
  entry: ModelCatalogEntry,
  route: ProviderModelRouteCandidate,
): boolean {
  if (!entry.api) {
    return true;
  }
  if (entry.baseUrl !== undefined) {
    return modelMatchesProviderModelRoute({
      provider,
      api: entry.api,
      baseUrl: entry.baseUrl,
      route,
    });
  }
  return entry.api === route.api;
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

function reconcileProspectiveProviderSlice(params: {
  candidate: PreparedModelCatalogSeedCandidate;
  provider: string;
  normalizeProvider: (provider: string) => string;
  confirmedListings: readonly ConfirmedProviderListing[];
}): PreparedModelCatalogInventory {
  const { candidate, provider, normalizeProvider, confirmedListings } = params;
  const slice = prepareProspectiveProviderSlice(candidate.inventory, provider, normalizeProvider);
  const candidateSequence = slice.providers.get(provider)?.acceptedDiscoverySequence;
  const supersedingListings =
    candidateSequence === undefined
      ? []
      : confirmedListings.filter(
          (listing) =>
            listing.candidate !== candidate &&
            listing.acceptedDiscoverySequence > candidateSequence,
        );
  if (supersedingListings.length === 0) {
    return slice;
  }
  const isWithdrawn = (entry: Pick<ModelCatalogEntry, "id" | "api" | "baseUrl">) =>
    isRowConfirmedWithdrawn({
      entry,
      inventory: slice,
      provider,
      normalizeProvider,
      supersedingListings,
    });
  const isWithdrawnListedId = (
    modelId: string,
    profileId: string | undefined,
    baseUrl: string | undefined,
    transport: string | undefined,
  ) => {
    const normalizedId = modelId.trim().toLowerCase();
    const normalizedBaseUrl = baseUrl ? normalizeCatalogRouteBaseUrl(baseUrl) : undefined;
    return supersedingListings.some((listing) => {
      if (
        profileId !== undefined
          ? listing.profileId !== profileId
          : !candidateHasDiscoveryProfile(slice, provider, normalizeProvider, listing.profileId)
      ) {
        return false;
      }
      if (listing.baseUrl && normalizedBaseUrl && listing.baseUrl !== normalizedBaseUrl) {
        return false;
      }
      if (transport && listing.apis.size > 0 && !listing.apis.has(transport)) {
        return false;
      }
      return !listing.listedIds.has(normalizedId);
    });
  };
  const entries = slice.catalog.entries.filter((entry) => !isWithdrawn(entry));
  const routeVariants = slice.catalog.routeVariants.filter((entry) => !isWithdrawn(entry));
  const runtimeModels = new Map<string, readonly Model[]>();
  for (const [modelProvider, models] of slice.runtimeModels) {
    const kept = models.filter(
      (model) =>
        !isWithdrawn({
          id: model.id,
          api: typeof model.api === "string" ? (model.api as ModelCatalogEntry["api"]) : undefined,
          baseUrl: typeof model.baseUrl === "string" ? model.baseUrl : undefined,
        }),
    );
    if (kept.length > 0) {
      runtimeModels.set(modelProvider, kept);
    }
  }
  const providerOutcomes = slice.catalog.providerOutcomes?.map((outcome) => {
    if (normalizeProvider(outcome.provider) !== provider || outcome.listedModelIds === undefined) {
      return outcome;
    }
    const nextListed = outcome.listedModelIds.filter(
      (id) =>
        !isWithdrawnListedId(
          id,
          outcome.profileId,
          outcome.modelAudioInput?.baseUrl,
          outcome.modelAudioInput?.api,
        ),
    );
    return {
      ...outcome,
      listedModelIds: nextListed,
    };
  });
  return {
    ...slice,
    runtimeModels,
    catalog: {
      ...slice.catalog,
      entries,
      routeVariants,
      ...(providerOutcomes !== undefined ? { providerOutcomes } : {}),
    },
  };
}

function scoreProspectiveProviderSeed(params: {
  candidate: PreparedModelCatalogSeedCandidate;
  slice: PreparedModelCatalogInventory;
  provider: string;
  requestedTargets: readonly CandidateRequestedTarget[];
  facts: PreparedModelRuntimeAgentFacts;
  metadataSnapshot: PreparedModelRuntimePluginGeneration["pluginMetadataSnapshot"];
  preparedRuntimeAuthModes: Readonly<Record<string, "api_key" | "oauth" | "token">>;
  normalizeProvider: (provider: string) => string;
  defaultAgentId: string | undefined;
}): ProspectiveProviderSeedScore {
  const {
    candidate,
    slice,
    provider,
    requestedTargets,
    facts,
    metadataSnapshot,
    preparedRuntimeAuthModes,
    normalizeProvider,
    defaultAgentId,
  } = params;
  const catalog = slice.catalog;
  const hasAcceptedOrigin = (catalog.acceptedDiscoveryOrigins ?? []).some(
    (origin) => normalizeProvider(origin.provider) === provider,
  );
  const usableRows = collectSeedProviderRows(catalog, provider, normalizeProvider);
  const hasUsableRows = usableRows.length > 0;
  const providerReady = isSeedProviderReady(catalog, provider, normalizeProvider, hasUsableRows);

  let matchesPrimaryModel = false;
  let canServePrimaryModel = false;
  let matchesRequestedModel = false;
  let canServeRequestedModel = false;
  const primaryMatchedRows: ModelCatalogEntry[] = [];
  const matchedModelRows: ModelCatalogEntry[] = [];
  if (requestedTargets.length > 0 && hasUsableRows) {
    const accountOutcomes = createAccountCatalogOutcomes(catalog.providerOutcomes);
    const authResolver = createModelAuthAvailabilityResolver({
      cfg: facts.input.config,
      agentId: facts.input.agentId,
      agentDir: facts.input.agentDir,
      workspaceDir: facts.input.workspaceDir,
      env: facts.env,
      authStore: facts.authStore,
      preparedRuntimeAuthStore: facts.authStore,
      metadataSnapshot,
      preparedRuntimeAuthModes,
      accountListsModel: accountOutcomes.accountListsModel,
    });
    for (const target of requestedTargets) {
      const targetRows = usableRows.filter(
        (entry) => findModelInCatalog([entry], provider, target.modelId) !== undefined,
      );
      if (targetRows.length === 0) {
        continue;
      }
      const evaluation = authResolver.evaluateRuntimeModelAuth(provider, {
        modelId: target.modelId,
        observedRoutes: listModelCatalogObservedRoutes(targetRows),
        ...(target.pinnedProfileId
          ? { pinnedProfileId: target.pinnedProfileId, requiredProfileId: target.pinnedProfileId }
          : {}),
      });
      if (evaluation.routeResolution?.kind === "incompatible") {
        continue;
      }
      matchesRequestedModel = true;
      matchedModelRows.push(...targetRows);
      if (target.isPrimary) {
        matchesPrimaryModel = true;
        primaryMatchedRows.push(...targetRows);
      }
      if (
        evaluation.availability === true &&
        (!evaluation.selectedRoute ||
          targetRows.some((entry) =>
            observedRowMatchesRoute(provider, entry, evaluation.selectedRoute!),
          ))
      ) {
        canServeRequestedModel = true;
        if (target.isPrimary) {
          canServePrimaryModel = true;
        }
      }
    }
  }

  const routePool =
    primaryMatchedRows.length > 0
      ? primaryMatchedRows
      : matchedModelRows.length > 0
        ? matchedModelRows
        : usableRows;
  const usableRouteCount = new Set(routePool.map(seedCatalogRouteKey)).size;

  return {
    usable: hasUsableRows || providerReady || hasAcceptedOrigin,
    canServePrimaryModel,
    matchesPrimaryModel,
    canServeRequestedModel,
    matchesRequestedModel,
    providerReady,
    hasUsableRows,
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
    Number(right.score.canServePrimaryModel) - Number(left.score.canServePrimaryModel) ||
    Number(right.score.matchesPrimaryModel) - Number(left.score.matchesPrimaryModel) ||
    Number(right.score.canServeRequestedModel) - Number(left.score.canServeRequestedModel) ||
    Number(right.score.matchesRequestedModel) - Number(left.score.matchesRequestedModel) ||
    Number(right.score.providerReady) - Number(left.score.providerReady) ||
    Number(right.score.hasUsableRows) - Number(left.score.hasUsableRows) ||
    Number(right.score.hasAcceptedOrigin) - Number(left.score.hasAcceptedOrigin) ||
    right.score.usableRouteCount - left.score.usableRouteCount ||
    Number(right.score.isDefaultAgent) - Number(left.score.isDefaultAgent) ||
    (left.candidate.agentId ?? "").localeCompare(right.candidate.agentId ?? "")
  );
}

function prepareProspectiveSeededProviderCatalog(params: {
  accessParams: Omit<
    PreparedModelRuntimeCatalogAccessParams,
    "seedInventory" | "prospectiveSeedCandidates" | "initialConfiguredCatalog"
  >;
  normalizeProvider: (provider: string) => string;
  eligibleProviders: readonly string[];
  canRefreshInBackground: (id: string) => boolean;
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
    canRefreshInBackground,
    prospectiveSeeds,
    inventoryKey,
    attemptKey,
    nativeSource,
    pluginFingerprint,
  } = params;
  const facts = accessParams.agentFacts;
  const metadataSnapshot = accessParams.pluginGeneration.pluginMetadataSnapshot;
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
        canRefreshInBackground,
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
  const requestedTargetsByProvider = resolveCandidateRequestedTargets(
    facts,
    metadataSnapshot,
    normalizeProvider,
  );
  const preparedRuntimeAuthModes = buildPreparedRuntimeFallbackAuthModes(facts, normalizeProvider);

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
    const confirmedListings = collectConfirmedProviderListings(
      matching,
      provider,
      normalizeProvider,
    );
    const requestedTargets = requestedTargetsByProvider.get(provider) ?? [];
    const ranked = matching
      .map((candidate) => {
        const slice = reconcileProspectiveProviderSlice({
          candidate,
          provider,
          normalizeProvider,
          confirmedListings,
        });
        return {
          candidate,
          slice,
          score: scoreProspectiveProviderSeed({
            candidate,
            slice,
            provider,
            requestedTargets,
            facts,
            metadataSnapshot,
            preparedRuntimeAuthModes,
            normalizeProvider,
            defaultAgentId,
          }),
        };
      })
      .filter(({ score }) => score.usable)
      .toSorted(compareProspectiveProviderSeeds);
    const winner = ranked[0];
    if (!winner) {
      continue;
    }
    const merged = mergePreparedModelCatalogInventory(
      retainedInventory,
      winner.slice,
      new Set([provider]),
      normalizeProvider,
    );
    const mergedOutcomes = merged.catalog.providerOutcomes ?? [];
    if (mergedOutcomes.length === 0) {
      merged.catalog.authoritative =
        retainedInventory?.catalog.authoritative !== false &&
        winner.slice.catalog.authoritative !== false;
    }
    retainedInventory = merged;
    const winnerAuth = getPreparedModelFullCatalogAuth(winner.candidate.inventory.catalog);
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
    "seedInventory" | "prospectiveSeedCandidates" | "initialConfiguredCatalog"
  >,
  normalizeProvider: (provider: string) => string,
  eligibleProviders: readonly string[],
  canRefreshInBackground: (id: string) => boolean,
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
      canRefreshInBackground,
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
      preparedProviderCatalogSource(
        facts,
        params.pluginGeneration,
        provider,
        normalizeProvider,
        canRefreshInBackground,
      ),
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
