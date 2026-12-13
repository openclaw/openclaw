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
import { preparedModelInventoryKeys } from "./prepared-model-runtime.facts.js";
import { fingerprintPreparedRuntimeFacts } from "./prepared-model-runtime.fingerprint.js";
import type {
  PreparedModelCatalogInventory,
  PreparedModelRuntimeOwner,
  PreparedModelRuntimePluginGeneration,
} from "./prepared-model-runtime.types.js";

/** Keep acquired provider scopes after auth replacement removes their rows. */
export function createCatalogInventoryPublisher(
  owner: Pick<PreparedModelRuntimeOwner, "catalogInventory">,
) {
  const acquiredProviderIds = new Set([
    ...(owner.catalogInventory?.acquiredProviderIds ?? []),
    ...(owner.catalogInventory?.providers.keys() ?? []),
  ]);
  return (inventory: PreparedModelCatalogInventory | undefined) => {
    // A native no-op does not replace the retained provider acquisition history.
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
    // An upgraded owning plugin may list different models; its rows are not carried across.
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

/** Reuse only catalog rows whose provider identity and credentials survived publication. */
export function prepareRetainedProviderCatalog(
  params: Omit<PreparedModelRuntimeCatalogAccessParams, "seedInventory">,
  normalizeProvider: (provider: string) => string,
  eligibleProviders: readonly string[],
  // Read once here so persistent catalog callbacks never retain another owner's inventory.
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
  // A seed proves rows only for the same plugin set; another workspace's plugins could provide
  // the same provider id with different code, so a different set starts cold.
  const inventory =
    params.inventoryOwner.catalogInventory ??
    (seed?.pluginFingerprint === pluginFingerprint ? seed : undefined);
  // Full acquisition also discovers providers outside eligibleProviders; only a full refresh
  // reacquires them, so every provider whose own identity is unchanged keeps its rows.
  const providerSources = new Map(
    [...new Set([...eligibleProviders, ...(inventory?.providers.keys() ?? [])])].map((provider) => [
      provider,
      preparedProviderCatalogSource(facts, params.pluginGeneration, provider, normalizeProvider),
    ]),
  );
  const previousAuth = inventory && getPreparedModelFullCatalogAuth(inventory.catalog);
  // A provider whose own config and credentials are unchanged keeps its rows visible; a changed
  // or removed provider loses them at once. Rows from another plugin generation stay
  // provisional until this generation rediscovers them.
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
    // A harness may list models from any agent or plugin setting, so native rows survive only an
    // unchanged native source. Native presence markers and empty credentials do not identify
    // an account.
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
    // Untagged harness rows describe the current host projection, not identified native
    // account inventory. Reacquire them with this generation before enriching API routes.
    retainedInventory.catalog.nativeHostRows = undefined;
  }
  // Changed providers and provisional rows are reacquired by this generation.
  const unretainedProviders = [...(inventory?.providers.keys() ?? [])].filter(
    (provider) => !provenProviders.has(provider),
  );
  // Only prepared facts escape; callbacks here would retain the previous inventory.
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

/** Providers whose source or credentials changed, including dropped and provisional rows. */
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
