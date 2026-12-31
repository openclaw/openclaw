import { resolveInstalledManifestRegistryIndexFingerprint } from "../plugins/manifest-registry-installed.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import {
  getPreparedModelFullCatalogAuth,
  hasSamePreparedModelCatalogAuth,
  preparedModelCatalogAuthIdentity,
  type PreparedModelCatalogAuth,
} from "./prepared-model-runtime-auth.js";
import type {
  PreparedModelRuntimeAgentFacts,
  PreparedModelRuntimeCatalogAccessParams,
} from "./prepared-model-runtime.catalog-contract.js";
import {
  filterNativeModelCatalogScopes,
  selectPreparedModelCatalogInventory,
} from "./prepared-model-runtime.catalog-publication.js";
import { collectPreparedModelRuntimeProviderIds } from "./prepared-model-runtime.configured.js";
import { preparedModelInventoryKeys } from "./prepared-model-runtime.facts.js";
import { fingerprintPreparedRuntimeFacts } from "./prepared-model-runtime.fingerprint.js";
import type {
  PreparedModelCatalogInventory,
  PreparedModelRuntimeOwner,
  PreparedModelRuntimePluginGeneration,
} from "./prepared-model-runtime.types.js";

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

export function prepareRetainedProviderCatalog(
  params: Omit<PreparedModelRuntimeCatalogAccessParams, "seedInventory">,
  normalizeProvider: (provider: string) => string,
  eligibleProviders: readonly string[],
  canRefreshInBackground: (id: string) => boolean,
  seed?: PreparedModelCatalogInventory,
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
    ...collectPreparedModelRuntimeProviderIds(facts.input.config, facts.credentials, true, []),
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
