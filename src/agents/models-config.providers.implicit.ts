/**
 * Discovers implicit model-provider config from plugin provider catalogs and
 * static catalogs. It merges discovered provider models with explicit config
 * while preserving user-controlled provider fields.
 */
import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { raceWithTimeout } from "@openclaw/retry";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import {
  resolveProviderCatalogDiscoveryTimeoutMs,
  withProviderCatalogExpiry,
  withProviderCatalogDiscoveryBudget,
} from "../plugins/provider-catalog-expiry.js";
import {
  resolveProviderCatalogFailure,
  type ProviderCatalogOutcome,
} from "../plugins/provider-catalog-outcome.js";
import {
  isProviderCatalogSourceAllowed,
  resolveConfiguredProviderCatalogBaseUrl,
} from "../plugins/provider-config-owner.js";
import {
  groupPluginDiscoveryProvidersByOrder,
  normalizePluginDiscoveryResult,
  prepareProviderStaticCatalog,
  resolveRuntimePluginDiscoveryProviders,
  runProviderCatalog,
  runProviderStaticCatalog,
  type PreparedProviderStaticCatalog,
} from "../plugins/provider-discovery.js";
import { servingContextDiscoveryModels } from "../plugins/provider-model-compat.js";
import { matchesProviderPluginRef } from "../plugins/provider-registry-shared.js";
import { prepareProviderExternalAuthWithPlugin } from "../plugins/provider-runtime.js";
import { getPluginRuntimeGenerationRegistry } from "../plugins/runtime/generation-state.js";
import { getPluginRuntimeLoadContextState } from "../plugins/runtime/load-context-state.js";
import { resolveManifestSyntheticAuthProviderRefState } from "../plugins/synthetic-auth.runtime.js";
import { resolveNonEnvSecretRefApiKeyMarker } from "../secrets/provider-credential-values.js";
import { runTasksWithConcurrency } from "../utils/run-with-concurrency.js";
import { ensureAuthProfileStoreAsync } from "./auth-profiles/store-runtime.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { isNonSecretApiKeyMarker } from "./model-auth-markers.js";
import { createPreparedModelCatalogProviderNormalizer } from "./model-catalog-provider-normalizer.js";
import { MODEL_RUNTIME_PROVIDER_DISCOVERY_TIMEOUT_MS } from "./model-catalog-timeouts.js";
import {
  mergeProviderModels,
  normalizeProviderMapKeys,
  type SourceModelFields,
} from "./models-config.merge.js";
import {
  buildPluginCatalogConfig,
  prepareProviderCatalogRun,
  reportProviderCatalogSecretFailure,
} from "./models-config.providers.catalog-context.js";
import {
  resolveImplicitProviderDiscoveryScope,
  type ProviderDiscoveryScope,
} from "./models-config.providers.discovery-scope.js";
import type {
  ProviderApiKeyResolver,
  ProviderAuthResolver,
  ProviderConfig,
} from "./models-config.providers.secrets.js";
import {
  createProviderApiKeyResolver,
  createProviderAuthResolver,
  resolveMissingProviderApiKey,
} from "./models-config.providers.secrets.js";
import {
  isRequestWideFailure,
  runProviderIsolated,
  skipFailedProvider,
} from "./provider-failure-isolation.js";

type ImplicitProviderParams = {
  agentDir: string;
  authStore?: AuthProfileStore;
  config?: OpenClawConfig;
  discoveryAuthConfig?: OpenClawConfig;
  discoveryAuthEnv?: NodeJS.ProcessEnv;
  sourceConfigForSecrets?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  workspaceDir?: string;
  explicitProviders?: Record<string, ProviderConfig> | null;
  pluginMetadataSnapshot?: Pick<PluginMetadataSnapshot, "index" | "manifestRegistry" | "owners">;
  preparedStaticProviderCatalog?: PreparedProviderStaticCatalog;
  providerDiscoveryProviderIds?: readonly string[];
  staticCatalogProviderIds?: readonly string[];
  providerDiscoveryTimeoutMs?: number;
  providerDiscoveryEntriesOnly?: boolean;
  onProviderCatalogOutcome?: (outcome: ProviderCatalogOutcome) => void;
  sourceModelFields?: SourceModelFields;
  /** Filled with the plugin whose discovery produced each provider id, hook aliases included. */
  discoveredProviderPluginIds?: Map<string, string>;
};

type ImplicitProviderContext = ImplicitProviderParams & {
  customCatalogs: Map<string, { config: OpenClawConfig; modelIds: ReadonlySet<string> }>;
  authStore: AuthProfileStore;
  env: NodeJS.ProcessEnv;
  providerDiscoveryScope?: ProviderDiscoveryScope;
  resolveProviderApiKey: ProviderApiKeyResolver;
  resolveProviderAuth: ProviderAuthResolver;
  normalizeProviderForScope: (provider: string) => string;
};

function resolveLiveProviderCatalogTimeoutMs(env: NodeJS.ProcessEnv): number | null {
  const live =
    env.OPENCLAW_LIVE_TEST === "1" || env.OPENCLAW_LIVE_GATEWAY === "1" || env.LIVE === "1";
  if (!live) {
    return null;
  }
  const raw = env.OPENCLAW_LIVE_PROVIDER_DISCOVERY_TIMEOUT_MS?.trim();
  if (!raw) {
    return 15_000;
  }
  const parsed = Number(raw);
  return /^[+]?\d+$/.test(raw) && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 15_000;
}

function resolveExistingImplicitProviderFromContext(params: {
  ctx: ImplicitProviderContext;
  providerIds: readonly string[];
}): ProviderConfig | undefined {
  for (const configuredProviders of [
    params.ctx.explicitProviders,
    params.ctx.config?.models?.providers,
  ]) {
    for (const providerId of params.providerIds) {
      const configured = findNormalizedProviderValue(configuredProviders ?? undefined, providerId);
      if (configured) {
        return configured;
      }
    }
  }
  return undefined;
}

function hasRuntimeProviderCatalog(
  provider: import("../plugins/types.js").ProviderPlugin,
): boolean {
  return typeof provider.catalog?.run === "function";
}

async function resolvePluginImplicitProviders(
  ctx: ImplicitProviderContext,
  providers: import("../plugins/types.js").ProviderPlugin[],
  preparedStaticConfigs?: ReadonlyMap<
    string,
    Pick<PreparedProviderStaticCatalog["entries"][number], "providerConfigs" | "failed">
  >,
): Promise<Record<string, ProviderConfig>> {
  const byOrder = groupPluginDiscoveryProvidersByOrder(providers);
  const merged: Record<string, ProviderConfig> = {};
  const selectedProviderIds = ctx.providerDiscoveryScope
    ? new Set([...ctx.providerDiscoveryScope.values()].flat())
    : undefined;
  const catalogCountsByPluginId = new Map<string, number>();
  for (const provider of providers) {
    if (!provider.catalog && !provider.staticCatalog) {
      continue;
    }
    const pluginId = provider.pluginId ?? normalizeProviderId(provider.id);
    catalogCountsByPluginId.set(pluginId, (catalogCountsByPluginId.get(pluginId) ?? 0) + 1);
  }
  for (const group of Object.values(byOrder)) {
    const discovered: Record<string, ProviderConfig> = {};
    const { results, hasError, firstError } = await runTasksWithConcurrency({
      limit: 4,
      errorMode: "stop",
      tasks: group.map((provider) => async () => {
        const pluginId = provider.pluginId ?? normalizeProviderId(provider.id);
        const ownerProviderIds = ctx.providerDiscoveryScope?.get(pluginId);
        const manifest = ctx.pluginMetadataSnapshot?.manifestRegistry.plugins.find(
          (plugin) => plugin.id === pluginId,
        );
        const useRuntimeCatalog =
          ctx.providerDiscoveryEntriesOnly !== true && hasRuntimeProviderCatalog(provider);
        const useStaticCatalog = Boolean(provider.staticCatalog) && !useRuntimeCatalog;
        const includeProvider = (providerId: string, sourceBaseUrl?: unknown) =>
          isProviderCatalogSourceAllowed({
            provider: providerId,
            config: ctx.config,
            plugin: manifest,
            sourceBaseUrl,
          });
        const canDiscoverProvider = (providerId: string) =>
          includeProvider(
            providerId,
            useRuntimeCatalog
              ? resolveConfiguredProviderCatalogBaseUrl(ctx.config, providerId)
              : undefined,
          );
        const scopedProviderIds =
          ctx.providerDiscoveryScope === undefined
            ? undefined
            : catalogCountsByPluginId.get(pluginId) === 1
              ? (ownerProviderIds ?? [])
              : (ownerProviderIds ?? []).filter((id) => matchesProviderPluginRef(provider, id));
        const providerIds = scopedProviderIds?.filter(canDiscoverProvider);
        const catalogProviderRefs = [
          provider.id,
          ...(provider.aliases ?? []),
          ...(provider.hookAliases ?? []),
          ...(catalogCountsByPluginId.get(pluginId) === 1 ? (manifest?.providers ?? []) : []),
        ];
        if (
          providerIds?.length === 0 ||
          (providerIds === undefined && !catalogProviderRefs.some(canDiscoverProvider))
        ) {
          return undefined;
        }
        const custom = ctx.customCatalogs.get(provider.id);
        const catalogConfig = custom?.config ?? buildPluginCatalogConfig(ctx, provider);
        const resolveCatalogProviderApiKey = (providerId?: string) => {
          const resolvedProviderId = providerId?.trim() || provider.id;
          const resolved = ctx.resolveProviderApiKey(resolvedProviderId);
          if (resolved.apiKey) {
            return resolved;
          }

          if (!matchesProviderPluginRef(provider, resolvedProviderId)) {
            return resolved;
          }

          const synthetic = provider.resolveSyntheticAuth?.({
            config: catalogConfig,
            provider: resolvedProviderId,
            providerConfig: catalogConfig.models?.providers?.[resolvedProviderId],
          });
          const syntheticApiKey = synthetic?.apiKey?.trim();
          if (!syntheticApiKey) {
            return resolved;
          }

          return {
            apiKey: isNonSecretApiKeyMarker(syntheticApiKey)
              ? syntheticApiKey
              : resolveNonEnvSecretRefApiKeyMarker("file"),
            discoveryApiKey: undefined,
          };
        };

        if (ctx.providerDiscoveryEntriesOnly === true && !provider.staticCatalog) {
          // Mandatory startup accepts only provider facts that do not execute live discovery.
          return undefined;
        }
        // Static catalogs are preferred for entries-only discovery and as a fallback
        // when runtime discovery produces no usable provider config.
        const preparedStatic = preparedStaticConfigs?.get(
          `${provider.pluginId ?? ""}\0${normalizeProviderId(provider.id)}`,
        );
        const outcomes: ProviderCatalogOutcome[] = [];
        const normalizedResult = await withProviderCatalogExpiry(
          async () => {
            let result;
            if (!useStaticCatalog) {
              result = await runProviderCatalogWithTimeout({
                provider,
                normalizeProviderForScope: ctx.normalizeProviderForScope,
                authStore: ctx.authStore,
                ...(providerIds !== undefined ? { providerIds } : {}),
                config: catalogConfig,
                agentDir: ctx.agentDir,
                workspaceDir: ctx.workspaceDir,
                env: ctx.env,
                resolveProviderApiKey: resolveCatalogProviderApiKey,
                resolveProviderAuth: (providerId, options) =>
                  ctx.resolveProviderAuth(providerId?.trim() || provider.id, options),
                reportCatalogOutcome: (outcome) => outcomes.push(outcome),
                timeoutMs:
                  ctx.providerDiscoveryTimeoutMs ?? resolveLiveProviderCatalogTimeoutMs(ctx.env),
              });
            }
            if (useStaticCatalog || (!result && provider.staticCatalog)) {
              if (preparedStatic && !preparedStatic.failed) {
                return preparedStatic.providerConfigs;
              }
              // A failed static run reports every selected identity so publication retains
              // their previous models as a refresh failure.
              const unavailable = providerIds ?? [provider.id];
              if (preparedStatic) {
                outcomes.push(
                  ...unavailable.map((id) => ({ provider: id, status: "unavailable" as const })),
                );
                return undefined;
              }
              result = await runProviderIsolated(
                {
                  providerIds: unavailable,
                  stage: "static catalog",
                  reportCatalogOutcome: (outcome) => outcomes.push(outcome),
                },
                async () => await runProviderStaticCatalog({ provider }),
              );
            }
            return result ? normalizePluginDiscoveryResult({ provider, result }) : undefined;
          },
          (acceptedProviders) => Object.keys(acceptedProviders ?? {}),
          custom?.modelIds,
        );
        return { provider, normalizedResult, includeProvider, outcomes };
      }),
    });
    // Settle admitted hooks before propagating failure; completion order must not change
    // model precedence or which provider outcome owns the published status.
    if (hasError) {
      throw firstError;
    }
    for (const result of results) {
      if (!result) {
        continue;
      }
      const { provider, normalizedResult, includeProvider, outcomes } = result;
      for (const outcome of outcomes) {
        ctx.onProviderCatalogOutcome?.(outcome);
      }
      if (!normalizedResult) {
        continue;
      }
      for (const [providerId, implicitProvider] of Object.entries(normalizedResult)) {
        if (
          !includeProvider(providerId, implicitProvider.baseUrl) ||
          (selectedProviderIds && !selectedProviderIds.has(normalizeProviderId(providerId)))
        ) {
          continue;
        }
        if (ctx.customCatalogs.has(provider.id)) {
          discovered[providerId] = implicitProvider;
          continue;
        }
        const existing =
          discovered[providerId] ??
          resolveExistingImplicitProviderFromContext({
            ctx,
            providerIds: [
              providerId,
              provider.id,
              ...(provider.aliases ?? []),
              ...(provider.hookAliases ?? []),
            ],
          });
        const mergedProvider =
          !existing || providerId === "ollama"
            ? implicitProvider
            : mergeProviderModels(implicitProvider, existing, {
                providerId,
                sourceModelFields: ctx.sourceModelFields,
              });
        discovered[providerId] = resolveMissingProviderApiKey({
          providerKey: providerId,
          provider: mergedProvider,
          env: ctx.env,
          profileApiKey: undefined,
        });
        if (provider.pluginId) {
          ctx.discoveredProviderPluginIds?.set(normalizeProviderId(providerId), provider.pluginId);
        }
      }
    }
    Object.assign(merged, discovered);
  }
  return merged;
}

export async function runProviderCatalogWithTimeout(
  params: Parameters<typeof runProviderCatalog>[0] & {
    agentDir: string;
    authStore: AuthProfileStore;
    timeoutMs: number | null;
  },
): Promise<Awaited<ReturnType<typeof runProviderCatalog>> | undefined> {
  const timeoutMs = params.timeoutMs;
  let active = true;
  const catalogParams = {
    ...params,
    isActive: () => active && params.isActive?.() !== false,
    reportCatalogOutcome: (outcome: ProviderCatalogOutcome) => {
      if (active && params.isActive?.() !== false) {
        params.reportCatalogOutcome?.(outcome);
      }
    },
  };
  const runCatalog = async () => {
    const prepared = await prepareProviderCatalogRun(catalogParams);
    if (!active) {
      return undefined;
    }
    const result = await runProviderCatalog({ ...prepared, isActive: catalogParams.isActive });
    if (!active) {
      return undefined;
    }
    return prepared.finalizeCatalogResult ? prepared.finalizeCatalogResult(result) : result;
  };
  try {
    const providerTimeouts = Object.fromEntries(
      Object.entries(params.config?.models?.providers ?? {})
        .flatMap(([id, config]): [string, number][] =>
          config.timeoutSeconds === undefined
            ? []
            : [[normalizeProviderId(id), config.timeoutSeconds * 1_000]],
        )
        .toSorted(([left], [right]) => left.localeCompare(right)),
    );
    const catalogRun = withProviderCatalogDiscoveryBudget(
      timeoutMs || null,
      runCatalog,
      providerTimeouts,
    );
    if (!timeoutMs) {
      return await catalogRun;
    }
    // Live discovery should not hang startup; a timeout skips this provider while
    // preserving the rest of the prepared catalog.
    return await raceWithTimeout(
      catalogRun,
      timeoutMs,
      () => {
        active = false;
        throw new Error(`provider catalog timed out after ${timeoutMs}ms: ${params.provider.id}`);
      },
      { ref: false },
    );
  } catch (error) {
    if (!isRequestWideFailure(error) && (await reportProviderCatalogSecretFailure(error, params))) {
      return undefined;
    }
    // A failing hook owns only its selected providers, not the healthy siblings in this batch.
    skipFailedProvider(error, {
      providerIds: params.providerIds ?? [params.provider.id],
      stage: "provider discovery",
      reportCatalogOutcome: params.reportCatalogOutcome,
    });
    return undefined;
  } finally {
    // A timed-out hook can still finish; its late reports no longer own this publication.
    active = false;
  }
}

/** Prepares sterile provider catalog results for one workspace/config generation. */
export async function prepareImplicitProviderStaticCatalog(
  params: Pick<
    ImplicitProviderParams,
    | "config"
    | "env"
    | "pluginMetadataSnapshot"
    | "providerDiscoveryProviderIds"
    | "staticCatalogProviderIds"
    | "workspaceDir"
  > & { signal?: AbortSignal },
): Promise<PreparedProviderStaticCatalog> {
  params.signal?.throwIfAborted();
  const env = params.env ?? process.env;
  const discoveryScope = resolveImplicitProviderDiscoveryScope(params);
  const registry = getPluginRuntimeGenerationRegistry();
  const loadContext = getPluginRuntimeLoadContextState(registry);
  const providers = await resolveRuntimePluginDiscoveryProviders({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env,
    onlyPluginIds: discoveryScope ? [...discoveryScope.keys()] : undefined,
    ...(params.pluginMetadataSnapshot
      ? { pluginMetadataSnapshot: params.pluginMetadataSnapshot }
      : {}),
    discoveryEntriesOnly: !registry,
    includeSyntheticAuthProviders: true,
  });
  const staticCatalogProviderIds = params.staticCatalogProviderIds
    ? new Set(params.staticCatalogProviderIds.map((provider) => normalizeProviderId(provider)))
    : undefined;
  const eligibleProviders = providers.filter((provider) => {
    const pluginId = provider.pluginId ?? normalizeProviderId(provider.id);
    const plugin = params.pluginMetadataSnapshot?.manifestRegistry.plugins.find(
      (candidate) => candidate.id === pluginId,
    );

    const soleStaticCatalog =
      providers.filter(
        (candidate) =>
          (candidate.pluginId ?? normalizeProviderId(candidate.id)) === pluginId &&
          candidate.staticCatalog,
      ).length === 1;
    const providerRefs = discoveryScope?.get(pluginId) ?? [
      provider.id,
      ...(provider.aliases ?? []),
      ...(provider.hookAliases ?? []),
      ...(soleStaticCatalog ? (plugin?.providers ?? []) : []),
    ];
    // A shared static hook can still serve an eligible selected sibling identity.
    return providerRefs.some(
      (providerRef) =>
        (soleStaticCatalog || matchesProviderPluginRef(provider, providerRef)) &&
        isProviderCatalogSourceAllowed({ provider: providerRef, config: params.config, plugin }),
    );
  });
  const prepared = await prepareProviderStaticCatalog({
    signal: params.signal,
    ...(staticCatalogProviderIds ? { providerIds: [...staticCatalogProviderIds] } : {}),
    providers: staticCatalogProviderIds
      ? eligibleProviders.filter((provider) => {
          if ([...staticCatalogProviderIds].some((id) => matchesProviderPluginRef(provider, id))) {
            return true;
          }
          const ownerProviderIds = provider.pluginId
            ? discoveryScope?.get(provider.pluginId)
            : undefined;
          // A family can publish several identities from one static hook without aliases.
          return (
            ownerProviderIds?.some((id) => staticCatalogProviderIds.has(id)) === true &&
            providers.filter(
              (candidate) => candidate.pluginId === provider.pluginId && candidate.staticCatalog,
            ).length === 1
          );
        })
      : eligibleProviders,
  });
  // Synthetic auth consumes the complete configured provider entrypoint set. Static results may
  // be narrower because startup only executes hooks for unresolved configured model refs.
  return Object.freeze({
    providers: Object.freeze(providers),
    // Capture before discovery awaits. Rebinding a retained registry invalidates these handles;
    // weak provenance must not extend the registry or its old config/environment lifetime.
    ...(registry && loadContext
      ? {
          runtimeProvenance: Object.freeze({
            registry: new WeakRef(registry),
            loadContext: new WeakRef(loadContext),
          }),
        }
      : {}),
    // Record excluded hooks as empty so later static consumers cannot execute them again.
    entries: Object.freeze([
      ...prepared.entries.map((entry) => {
        const plugin = params.pluginMetadataSnapshot?.manifestRegistry.plugins.find(
          (candidate) => candidate.id === (entry.provider.pluginId ?? entry.provider.id),
        );
        const providerEntries = Object.entries(entry.providerConfigs);
        const eligible = providerEntries.filter(([provider]) =>
          isProviderCatalogSourceAllowed({ provider, config: params.config, plugin }),
        );
        if (eligible.length === providerEntries.length) {
          return entry;
        }
        const providerConfigs = Object.fromEntries(eligible);
        return {
          provider: entry.provider,
          providerConfigs,
        };
      }),
      ...providers
        .filter((provider) => provider.staticCatalog && !eligibleProviders.includes(provider))
        .map((provider) => ({ provider, providerConfigs: {} })),
    ]),
  });
}

/** Resolve all implicit provider configs contributed by runtime plugin discovery. */
export async function resolveImplicitProviders(
  params: ImplicitProviderParams,
): Promise<NonNullable<OpenClawConfig["models"]>["providers"]> {
  const env = params.env ?? process.env;
  const unownedProviderIds = new Set<string>();
  const discoveryScope = resolveImplicitProviderDiscoveryScope({ ...params, unownedProviderIds });
  const discoveryPluginIds = discoveryScope ? [...discoveryScope.keys()] : undefined;
  // The runtime config has already resolved SecretRefs at its owning boundary.
  // Re-resolving source refs here would execute unrelated file/exec providers on catalog reads.
  const discoveryAuthConfig = params.discoveryAuthConfig ?? params.config;
  const discoveryAuthEnv = params.discoveryAuthEnv ?? env;
  const sourceConfigForSecrets = params.providerDiscoveryEntriesOnly
    ? undefined
    : (params.sourceConfigForSecrets ?? params.config);
  const inDiscoveryScope = (provider: { pluginId?: string }) =>
    discoveryPluginIds === undefined ||
    (provider.pluginId !== undefined && discoveryPluginIds.includes(provider.pluginId));
  const preparedStaticEntries = params.preparedStaticProviderCatalog
    ? params.preparedStaticProviderCatalog.entries.filter(({ provider }) =>
        inDiscoveryScope(provider),
      )
    : undefined;
  const provenance = params.preparedStaticProviderCatalog?.runtimeProvenance;
  const registry = getPluginRuntimeGenerationRegistry();
  const loadContext = getPluginRuntimeLoadContextState(registry);
  const reuseRuntimeProviders =
    registry !== undefined &&
    loadContext !== undefined &&
    provenance?.registry.deref() === registry &&
    provenance.loadContext.deref() === loadContext;
  const preparedProviders =
    (params.providerDiscoveryEntriesOnly === true || reuseRuntimeProviders) &&
    params.preparedStaticProviderCatalog?.providers
      ? params.preparedStaticProviderCatalog.providers.filter(
          (provider) =>
            inDiscoveryScope(provider) &&
            // Preparation also retains auth-only siblings; they must not replace catalogs
            // with the same identity or enter live catalog credential preparation.
            (params.providerDiscoveryEntriesOnly === true ||
              (provider.catalog ?? provider.staticCatalog)),
        )
      : [];
  const preparedPluginIds = new Set(
    preparedProviders.flatMap((provider) => (provider.pluginId ? [provider.pluginId] : [])),
  );
  const missingDiscoveryPluginIds =
    discoveryPluginIds?.filter((pluginId) => !preparedPluginIds.has(pluginId)) ??
    (preparedProviders.length > 0 ? undefined : discoveryPluginIds);
  const resolvedProviders =
    missingDiscoveryPluginIds === undefined || missingDiscoveryPluginIds.length > 0
      ? await resolveRuntimePluginDiscoveryProviders({
          config: params.config,
          workspaceDir: params.workspaceDir,
          env,
          onlyPluginIds: missingDiscoveryPluginIds,
          ...(params.pluginMetadataSnapshot
            ? { pluginMetadataSnapshot: params.pluginMetadataSnapshot }
            : {}),
          ...(params.providerDiscoveryEntriesOnly === true ? { discoveryEntriesOnly: true } : {}),
        })
      : [];
  const discoveryProviders = [
    ...new Map(
      [...resolvedProviders, ...preparedProviders].map((provider) => [
        `${provider.pluginId ?? ""}\0${normalizeProviderId(provider.id)}`,
        provider,
      ]),
    ).values(),
  ];
  const syntheticRefs = resolveManifestSyntheticAuthProviderRefState({
    config: discoveryAuthConfig,
    env,
    workspaceDir: params.workspaceDir,
    ...(params.pluginMetadataSnapshot ? { index: params.pluginMetadataSnapshot.index } : {}),
  }).refs.map(normalizeProviderId);
  const syntheticProviders = discoveryProviders.filter((provider) =>
    syntheticRefs.some((ref) => matchesProviderPluginRef(provider, ref)),
  );
  const configuredSyntheticRefs = Object.entries(
    discoveryAuthConfig?.models?.providers ?? {},
  ).flatMap(([provider, { api }]) =>
    api &&
    (syntheticRefs.includes(normalizeProviderId(api)) ||
      syntheticProviders.some((candidate) => matchesProviderPluginRef(candidate, api)))
      ? [normalizeProviderId(provider)]
      : [],
  );
  const scopedRefs = discoveryScope ? new Set([...discoveryScope.values()].flat()) : undefined;
  // Prepare declared native refs and their configured API aliases without reopening
  // unrelated discovery. Already-resolved descriptors retain hook-alias matching.
  for (const provider of new Set([...syntheticRefs, ...configuredSyntheticRefs])) {
    if (scopedRefs && !scopedRefs.has(provider)) {
      continue;
    }
    await prepareProviderExternalAuthWithPlugin({
      config: discoveryAuthConfig,
      env: discoveryAuthEnv,
      workspaceDir: params.workspaceDir,
      provider,
      context: {
        config: discoveryAuthConfig,
        provider,
        providerConfig: findNormalizedProviderValue(
          discoveryAuthConfig?.models?.providers,
          provider,
        ),
      },
    });
  }
  const authStore =
    params.authStore ??
    (discoveryProviders.length > 0
      ? await ensureAuthProfileStoreAsync(params.agentDir, {
          allowKeychainPrompt: false,
          externalCliProviderIds: params.providerDiscoveryProviderIds,
        })
      : { version: 1, profiles: {} });
  const authInputs = [
    env,
    authStore,
    discoveryAuthConfig,
    sourceConfigForSecrets,
    params.workspaceDir,
    discoveryAuthEnv,
  ] as const;
  const metadata = params.pluginMetadataSnapshot;
  const context: ImplicitProviderContext = {
    ...params,
    customCatalogs: new Map(),
    normalizeProviderForScope:
      discoveryScope && metadata
        ? createPreparedModelCatalogProviderNormalizer(
            { ...metadata, plugins: metadata.manifestRegistry.plugins },
            params.config ?? {},
            env,
          )
        : normalizeProviderId,
    authStore,
    env,
    ...(discoveryScope ? { providerDiscoveryScope: discoveryScope } : {}),
    resolveProviderApiKey: createProviderApiKeyResolver(...authInputs),
    resolveProviderAuth: createProviderAuthResolver(...authInputs),
  };
  const hasLiveCatalog = discoveryProviders.some(hasRuntimeProviderCatalog);
  if (params.providerDiscoveryEntriesOnly !== true && hasLiveCatalog) {
    const { prepareProviderDiscoveryAuth } =
      await import("./models-config.providers.discovery-auth.runtime.js");
    Object.assign(context, await prepareProviderDiscoveryAuth(context, discoveryAuthConfig));
  }
  const preparedStaticConfigs = new Map(
    preparedStaticEntries?.map(({ provider, providerConfigs, failed }) => [
      `${provider.pluginId ?? ""}\0${normalizeProviderId(provider.id)}`,
      { providerConfigs, failed },
    ]) ?? [],
  );
  if (
    !params.providerDiscoveryEntriesOnly &&
    params.onProviderCatalogOutcome &&
    unownedProviderIds.size > 0
  ) {
    const declared = normalizeProviderMapKeys(params.explicitProviders);
    const prepared = normalizeProviderMapKeys(params.discoveryAuthConfig?.models?.providers);
    for (const id of unownedProviderIds) {
      const provider = declared[id];
      if (!provider || discoveryProviders.some((entry) => matchesProviderPluginRef(entry, id))) {
        continue;
      }
      const models = servingContextDiscoveryModels(provider);
      if (!models.length) {
        continue;
      }
      const transport = prepared[id] ?? provider;
      context.customCatalogs.set(id, {
        config: { ...params.config, models: { providers: { [id]: provider } } },
        modelIds: new Set(models.map((model) => model.id)),
      });
      discoveryProviders.push({
        id,
        label: id,
        auth: [],
        catalog: {
          async run(ctx) {
            const { discoverOpenAICompatibleLocalModels } =
              await import("../plugins/provider-self-hosted-discovery.js");
            const result = await discoverOpenAICompatibleLocalModels({
              baseUrl: provider.baseUrl,
              label: id,
              configuredProvider: {
                config: ctx.config,
                id,
                catalogDeclaration: transport,
              },
              timeoutMs: resolveProviderCatalogDiscoveryTimeoutMs(
                id,
                MODEL_RUNTIME_PROVIDER_DISCOVERY_TIMEOUT_MS,
              ),
              env: ctx.env,
              signal: ctx.signal,
              rawResult: true,
              captureServingLimits: true,
              discoverRuntimeContext: false,
            });
            const outcome: ProviderCatalogOutcome =
              result.kind === "success"
                ? { provider: id, status: "ready" }
                : resolveProviderCatalogFailure(
                    { provider: id },
                    result.kind === "http-error" ? result.status : undefined,
                  );
            return { provider, outcomes: [outcome] };
          },
        },
      });
    }
  }
  return resolvePluginImplicitProviders(context, discoveryProviders, preparedStaticConfigs);
}
